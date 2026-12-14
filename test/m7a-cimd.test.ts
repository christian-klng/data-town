import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import {
  cacheSeconds,
  isPublicAddress,
  parseClientIdUrl,
  safeMetadataFetcher,
  type MetadataFetcher,
  type MetadataResponse,
} from "../src/oauth/cimd.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M7a: Clients per Client ID Metadata Document (CIMD) über echtes HTTP und echtes Postgres. Die Dokumente kommen
 * aus einem nachgebauten Abruf; der echte Abruf mit SSRF-Schutz ist weiter unten einzeln geprüft.
 */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};
let benMcp = "";

/** Nachgebautes Netz: Adresse → Antwort (oder Fehler). Zählt die Abrufe. */
const documents = new Map<string, MetadataResponse | Error>();
const fetched: string[] = [];
const fakeFetch: MetadataFetcher = async (url) => {
  fetched.push(url.toString());
  const answer = documents.get(url.toString());
  if (!answer) throw new Error("ECONNREFUSED");
  if (answer instanceof Error) throw answer;
  return answer;
};

const CHATGPT = "https://chatgpt.example/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.example/connector_platform_oauth_redirect";
const json = (doc: unknown, cacheControl?: string): MetadataResponse => ({ status: 200, cacheControl, body: JSON.stringify(doc) });

async function person(key: string, role: string, name: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base, cookie: people[who]!.cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** /oauth/authorize wie ein KI-Client. Liefert die Weiterleitung. */
async function authorize(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${base}/mcp/${benMcp}`,
    state: "zustand-1",
    ...extra,
  });
  const response = await fetch(`${base}/oauth/authorize?${params}`, { redirect: "manual" });
  return { status: response.status, location: new URL(response.headers.get("location") ?? `${base}/`), verifier };
}

async function token(params: Record<string, string>) {
  const response = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return { status: response.status, json: (await response.json()) as Record<string, string> };
}

/** Ganze Anmeldung mit Zustimmung als Ben. Liefert die Tokens. */
async function connect(clientId: string, redirectUri: string) {
  const start = await authorize(clientId, redirectUri);
  expect(start.location.pathname).toBe("/oauth/freigabe");
  const requestId = start.location.searchParams.get("anfrage")!;
  const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
  const back = new URL(decision.json.redirectTo as string);
  expect(back.searchParams.get("iss")).toBe(base);
  expect(back.searchParams.get("state")).toBe("zustand-1");
  const tokens = await token({
    grant_type: "authorization_code",
    code: back.searchParams.get("code")!,
    redirect_uri: redirectUri,
    code_verifier: start.verifier,
    client_id: clientId,
    resource: `${base}/mcp/${benMcp}`,
  });
  expect(tokens.status).toBe(200);
  return tokens.json;
}

const clientRows = () => sql<{ id: string; kind: string; name: string }[]>`select id, kind, name from oauth_clients order by created_at`;

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = { ...testDeps(sql), clientMetadataFetch: fakeFetch };
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
  const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "ChatGPT von Ben" });
  benMcp = (created.json.mcp as { id: string }).id;
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("M7a: Client ID Metadata Documents", () => {
  it("bietet CIMD in den Metadaten an, für öffentliche Clients", async () => {
    const metadata = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      issuer: base,
    });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.registration_endpoint).toBe(`${base}/oauth/register`);
  });

  it("verbindet einen Client per Dokument; die Zustimmung zeigt die geprüfte Domain", async () => {
    documents.set(
      CHATGPT,
      json({
        client_id: CHATGPT,
        client_name: "ChatGPT",
        redirect_uris: [CHATGPT_REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        // Wie bei ChatGPT: bevorzugt private_key_jwt, kann aber auch öffentlich.
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        token_endpoint_auth_method: "private_key_jwt",
      }),
    );
    const start = await authorize(CHATGPT, CHATGPT_REDIRECT);
    expect(start.location.pathname).toBe("/oauth/freigabe");
    const consent = await api("ben", "GET", `/api/oauth/requests/${start.location.searchParams.get("anfrage")}`);
    expect(consent.json.client).toEqual({
      name: "ChatGPT (chatgpt.example)",
      redirectHost: "chatgpt.example",
      domain: "chatgpt.example",
      localRedirect: false,
    });
    expect(fetched).toEqual([CHATGPT]);

    const tokens = await connect(CHATGPT, CHATGPT_REDIRECT);
    expect(tokens.access_token).toMatch(/^dta_/);
    const list = await fetch(`${base}/mcp/${benMcp}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "chatgpt", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(list.status).toBe(200);

    const renewed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: CHATGPT });
    expect(renewed.status).toBe(200);

    // Ein Eintrag für den Client, egal wie oft er sich verbindet; das Dokument kommt aus dem Zwischenspeicher.
    await connect(CHATGPT, CHATGPT_REDIRECT);
    expect(fetched).toEqual([CHATGPT]);
    expect(await clientRows()).toEqual([{ id: CHATGPT, kind: "cimd", name: "ChatGPT (chatgpt.example)" }]);
    const connected = (await listAudit(sql, { category: "mcp", limit: 20 })).filter((entry) => entry.action === "mcp.connected");
    expect(connected[0]?.details).toMatchObject({ client: "ChatGPT (chatgpt.example)" });
  });

  it("lädt das Dokument nach Ablauf neu und lehnt dann ab, wenn es nicht mehr passt", async () => {
    await sql`update oauth_clients set metadata_expires_at = now() - interval '1 second' where id = ${CHATGPT}`;
    documents.set(CHATGPT, json({ client_id: CHATGPT, client_name: "ChatGPT neu", redirect_uris: [CHATGPT_REDIRECT] }, "max-age=120"));
    await connect(CHATGPT, CHATGPT_REDIRECT);
    expect(fetched).toHaveLength(2);
    const [row] = await sql<{ name: string; seconds: number }[]>`
      select name, extract(epoch from metadata_expires_at - metadata_fetched_at)::int as seconds from oauth_clients where id = ${CHATGPT}`;
    expect(row).toEqual({ name: "ChatGPT neu (chatgpt.example)", seconds: 120 });

    // Abgelaufen und nicht erreichbar: keine neue Anmeldung (sicher), bestehende Verbindungen erneuern weiter.
    const tokens = await connect(CHATGPT, CHATGPT_REDIRECT);
    await sql`update oauth_clients set metadata_expires_at = now() - interval '1 second' where id = ${CHATGPT}`;
    documents.set(CHATGPT, new Error("Zeitüberschreitung"));
    const blocked = await authorize(CHATGPT, CHATGPT_REDIRECT);
    expect(blocked.location.pathname).toBe("/oauth/fehler");
    expect(blocked.location.searchParams.get("grund")).toBe("client_metadata");
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: CHATGPT })).status).toBe(200);
  });

  it("prüft die Rückleitung gegen das Dokument und nennt den Aussteller auch bei Fehlern", async () => {
    documents.set(CHATGPT, json({ client_id: CHATGPT, client_name: "ChatGPT", redirect_uris: [CHATGPT_REDIRECT] }));
    const wrong = await authorize(CHATGPT, "https://angreifer.example/callback");
    expect(wrong.location.pathname).toBe("/oauth/fehler");
    expect(wrong.location.searchParams.get("grund")).toBe("redirect_uri");

    const badType = await authorize(CHATGPT, CHATGPT_REDIRECT, { response_type: "token" });
    expect(badType.location.origin + badType.location.pathname).toBe(CHATGPT_REDIRECT);
    expect(badType.location.searchParams.get("error")).toBe("unsupported_response_type");
    expect(badType.location.searchParams.get("iss")).toBe(base);

    const denied = await authorize(CHATGPT, CHATGPT_REDIRECT);
    const decision = await api("ben", "POST", `/api/oauth/requests/${denied.location.searchParams.get("anfrage")}/decision`, { approve: false });
    const back = new URL(decision.json.redirectTo as string);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("iss")).toBe(base);
  });

  it("lehnt ungültige Dokumente und Adressen ab, ohne einen Client anzulegen", async () => {
    const before = (await clientRows()).length;
    const cases: [string, MetadataResponse | Error | null][] = [
      ["https://a.example/falsche-id.json", json({ client_id: "https://b.example/x.json", client_name: "X", redirect_uris: [CHATGPT_REDIRECT] })],
      ["https://a.example/geheim.json", json({ client_id: "https://a.example/geheim.json", client_name: "X", redirect_uris: [CHATGPT_REDIRECT], client_secret: "s" })],
      ["https://a.example/jwt.json", json({ client_id: "https://a.example/jwt.json", client_name: "X", redirect_uris: [CHATGPT_REDIRECT], token_endpoint_auth_method: "private_key_jwt" })],
      ["https://a.example/ohne-name.json", json({ client_id: "https://a.example/ohne-name.json", redirect_uris: [CHATGPT_REDIRECT] })],
      ["https://a.example/unsicher.json", json({ client_id: "https://a.example/unsicher.json", client_name: "X", redirect_uris: ["http://angreifer.example/cb"] })],
      ["https://a.example/kein-json.json", { status: 200, body: "<html>" }],
      ["https://a.example/weiter.json", { status: 302, body: "" }],
      ["https://a.example/weg.json", new Error("Zeitüberschreitung")],
      ["https://a.example", null],
      ["https://a.example/a/../b.json", null],
      ["https://nutzer:pw@a.example/x.json", null],
    ];
    for (const [clientId, answer] of cases) {
      if (answer) documents.set(clientId, answer);
      const start = await authorize(clientId, CHATGPT_REDIRECT);
      expect(start.location.pathname, clientId).toBe("/oauth/fehler");
      expect(start.location.searchParams.get("grund"), clientId).toBe("client_metadata");
    }
    // Ungültige Adressen werden gar nicht erst abgerufen.
    expect(fetched.some((url) => url.includes("nutzer") || url === "https://a.example/" || url.includes(".."))).toBe(false);
    expect((await clientRows()).length).toBe(before);
    // http ist keine CIMD-Adresse und auch kein registrierter Client.
    expect((await authorize("http://a.example/x.json", CHATGPT_REDIRECT)).location.searchParams.get("grund")).toBe("client");
  });

  it("warnt bei Rückleitung an localhost, weil die Domain dann nichts beweist", async () => {
    const cli = "https://werkzeug.example/cli.json";
    documents.set(cli, json({ client_id: cli, client_name: "CLI", redirect_uris: ["http://127.0.0.1/callback"] }));
    const start = await authorize(cli, "http://127.0.0.1:43123/callback");
    const consent = await api("ben", "GET", `/api/oauth/requests/${start.location.searchParams.get("anfrage")}`);
    expect(consent.json.client).toMatchObject({ domain: "werkzeug.example", localRedirect: true });
  });

  it("lässt die Selbst-Registrierung für ältere Clients bestehen, auch mit application_type", async () => {
    const response = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Alt", redirect_uris: ["http://localhost:9999/cb"], application_type: "native" }),
    });
    expect(response.status).toBe(201);
    const client = (await response.json()) as { client_id: string };
    expect(client.client_id).toMatch(/^dtc_/);
    const start = await authorize(client.client_id, "http://localhost:9999/cb");
    const consent = await api("ben", "GET", `/api/oauth/requests/${start.location.searchParams.get("anfrage")}`);
    expect(consent.json.client).toMatchObject({ name: "Alt", domain: null });
  });
});

describe("M7a: Abruf der Client-Dokumente (SSRF-Schutz)", () => {
  it("erkennt öffentliche Adressen", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
    for (const address of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "2001:db8::1", "2002:7f00:1::", "2001:0:4136::1", "nicht-ip",
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it("verbindet nie, wenn der Name auf eine nicht öffentliche Adresse zeigt", async () => {
    const lookups: string[] = [];
    const fetcher = (addresses: string[]) =>
      safeMetadataFetcher({
        lookup: async (hostname) => {
          lookups.push(hostname);
          return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
        },
        timeoutMs: 1000,
      });
    await expect(fetcher(["127.0.0.1"])(new URL("https://intern.example/x.json"))).rejects.toThrow(/nicht öffentlich/);
    await expect(fetcher(["8.8.8.8", "10.0.0.5"])(new URL("https://gemischt.example/x.json"))).rejects.toThrow(/10\.0\.0\.5/);
    await expect(fetcher(["169.254.169.254"])(new URL("https://metadaten.example/x.json"))).rejects.toThrow(/nicht öffentlich/);
    await expect(fetcher([])(new URL("https://leer.example/x.json"))).rejects.toThrow(/nicht auflösbar/);
    expect(lookups).toEqual(["intern.example", "gemischt.example", "metadaten.example", "leer.example"]);
  });

  it("bricht nach der Zeitgrenze ab", async () => {
    const slow = safeMetadataFetcher({ lookup: () => new Promise(() => {}), timeoutMs: 50 });
    await expect(slow(new URL("https://langsam.example/x.json"))).rejects.toThrow(/Zeitüberschreitung/);
  });

  it("hält Dokumente nach Cache-Control, zwischen 1 Minute und 24 Stunden", () => {
    expect(cacheSeconds(undefined)).toBe(3600);
    expect(cacheSeconds("public, max-age=600")).toBe(600);
    expect(cacheSeconds("max-age=5")).toBe(60);
    expect(cacheSeconds("max-age=9999999")).toBe(86400);
    expect(cacheSeconds("no-store")).toBe(60);
  });

  it("nimmt nur normalisierte HTTPS-Adressen mit Pfad", () => {
    expect(parseClientIdUrl("https://chatgpt.com/oauth/client.json").hostname).toBe("chatgpt.com");
    for (const bad of ["https://chatgpt.com", "https://chatgpt.com/", "http://chatgpt.com/x", "https://CHATGPT.com/x", "https://a.example/x#y", "https://a.example/./x"]) {
      expect(() => parseClientIdUrl(bad), bad).toThrow();
    }
  });
});
