import { UnauthorizedError, type Client, type OAuthTokens } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { githubConnector } from "../src/connectors/github/index.js";
import { createVault } from "../src/crypto/vault.js";
import { migrate } from "../src/db/migrate.js";
import { connectorContext, sourceInfo } from "../src/sources/sources.js";
import { protocolInfo } from "../src/web/routes/mcp.js";
import { buildServer } from "../src/web/server.js";
import { MemoryProvider, TEST_ERA, testClient, transport as mcpTransport } from "./mcp-client.js";
import { fetchVia, startFakeGitHub, TEST_APP_ID, TEST_PRIVATE_KEY, type FakeGitHub } from "./fake-github.js";
import { resetDatabase, silentLogger, TEST_MASTER_KEY, testDb, testDeps } from "./helpers.js";

/**
 * Erster Durchstich (M2), Ende-zu-Ende über echtes HTTP:
 * GitHub-Quelle anlegen → synchronisieren → einstufen → MCP anlegen → ein MCP-Client aus dem offiziellen SDK
 * verbindet sich per OAuth (Selbst-Registrierung, PKCE, Zustimmung) → liest Issues, Code → 🔴 und ⬜ bleiben
 * unsichtbar → alles steht im Log.
 */

const sql = testDb();
let fake: FakeGitHub;
let deps: ReturnType<typeof testDeps>;
let app: ReturnType<typeof buildServer>;
let base = "";

type Role = "admin" | "pruefer" | "mitarbeiter";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: Role, name: string): Promise<{ id: string; cookie: string }> {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")})
    returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}` };
  return people[key]!;
}

async function api(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base };
  if (who) headers.cookie = people[who]!.cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // keine JSON-Antwort, z.B. Weiterleitung
  }
  return { status: response.status, json, headers: response.headers };
}

beforeAll(async () => {
  fake = await startFakeGitHub();
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  deps = { ...testDeps(sql), fetch: fetchVia(fake) };
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
});

afterAll(async () => {
  await app.close();
  await fake.close();
  await sql.end();
});

describe("Erster Durchstich: GitHub über MCP", () => {
  let sourceId = "";
  const objects: Record<string, string> = {};
  let benMcp = "";
  let annaMcp = "";
  const provider = new MemoryProvider();
  let client: Client;

  it("legt die GitHub-Quelle an, prüft sie und synchronisiert die Repos als ⬜ nicht eingestuft", async () => {
    const forbidden = await api("ben", "POST", "/api/admin/sources/github", { name: "x", appId: "1", privateKey: "x" });
    expect(forbidden.status).toBe(403);

    const wrongKey = await api("anna", "POST", "/api/admin/sources/github", {
      name: "GitHub acme",
      appId: "999",
      privateKey: TEST_PRIVATE_KEY,
    });
    expect(wrongKey.status).toBe(400);

    const created = await api("anna", "POST", "/api/admin/sources/github", {
      name: "GitHub acme",
      appId: TEST_APP_ID,
      privateKey: TEST_PRIVATE_KEY,
    });
    expect(created.status).toBe(200);
    const source = created.json.source as { id: string; healthStatus: string; counts: Record<string, number> };
    sourceId = source.id;
    expect(source.healthStatus).toBe("green");
    expect(source.counts.unclassified).toBe(3);

    // Der private Schlüssel liegt nur verschlüsselt in der Datenbank.
    const [row] = await sql<{ credentials_enc: string; config: unknown }[]>`select credentials_enc, config from sources`;
    expect(row!.credentials_enc).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(row!.config)).not.toContain("PRIVATE KEY");
    expect(createVault(TEST_MASTER_KEY).decrypt(row!.credentials_enc)).toContain("PRIVATE KEY");

    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    for (const object of detail.json.objects as { id: string; name: string; classification: string }[]) {
      objects[object.name] = object.id;
      expect(object.classification).toBe("unclassified");
    }
    expect(Object.keys(objects).sort()).toEqual(["acme/gehaelter", "acme/neu", "acme/website"]);
  });

  it("stuft ein: website ⚪ intern, gehaelter 🔴 gesperrt, neu bleibt ⬜", async () => {
    const internal = await api("anna", "POST", "/api/admin/objects/classify", {
      ids: [objects["acme/website"]],
      classification: "internal",
    });
    expect(internal.json).toEqual({ changed: 1 });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["acme/gehaelter"]], classification: "blocked" });
    const again = await api("anna", "POST", "/api/admin/objects/classify", {
      ids: [objects["acme/website"]],
      classification: "internal",
    });
    expect(again.json).toEqual({ changed: 0 });
    expect((await api("ben", "POST", "/api/admin/objects/classify", { ids: [objects["acme/neu"]], classification: "public" })).status).toBe(403);
  });

  it("legt MCPs an; den eigenen MCP eines Admins gibt eine zweite Person frei", async () => {
    const forBen = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben" });
    expect(forBen.status).toBe(200);
    const mcp = forBen.json.mcp as { id: string; status: string; url: string; templateLabel: string };
    benMcp = mcp.id;
    expect(mcp).toMatchObject({ status: "active", url: `${base}/mcp/${mcp.id}`, templateLabel: "Nur lesen" });

    // Anna ist die einzige Admin, aber es gibt Ben … der zählt nicht. Ein Prüfer muss zustimmen.
    await person("paula", "pruefer", "Paula Prüferin");
    const own = await api("anna", "POST", "/api/admin/mcps", { userId: people.anna!.id, name: "Annas Claude" });
    annaMcp = (own.json.mcp as { id: string }).id;
    expect(own.json.mcp).toMatchObject({ status: "pending" });
    expect((await api("anna", "POST", `/api/admin/mcps/${annaMcp}/approve`)).status).toBe(403);
    expect((await api("ben", "POST", `/api/admin/mcps/${annaMcp}/approve`)).status).toBe(403);
    const approved = await api("paula", "POST", `/api/admin/mcps/${annaMcp}/approve`);
    expect(approved.json.mcp).toMatchObject({ status: "active", approvedByLabel: "Paula Prüferin", approvedWithoutSecondPerson: false });

    const mine = await api("ben", "GET", "/api/my/mcps");
    expect((mine.json.mcps as { id: string }[]).map((m) => m.id)).toEqual([benMcp]);
  });

  it("gibt Rechte pro Person nur auf freigegebene Objekte, standardmäßig gesperrt", async () => {
    const grant = (who: string, body: Record<string, unknown>) => api(who, "PUT", "/api/admin/grants", body);
    const ben = people.ben!.id;
    expect((await api("anna", "GET", `/api/admin/grants?userId=${ben}`)).json.grants).toEqual([]);

    // 🔴 und ⬜ lassen sich nicht vergeben, Schreiben nicht, solange die Quelle nur lesen darf, Mitarbeiter dürfen nichts vergeben.
    expect((await grant("anna", { userId: ben, objectId: objects["acme/gehaelter"], read: true })).status).toBe(400);
    expect((await grant("anna", { userId: ben, objectId: objects["acme/neu"], read: true })).status).toBe(400);
    expect((await grant("anna", { userId: ben, objectId: objects["acme/website"], read: true, write: true })).status).toBe(400);
    expect((await grant("ben", { userId: ben, objectId: objects["acme/website"], read: true })).status).toBe(403);

    const given = await grant("anna", { userId: ben, objectId: objects["acme/website"], read: true });
    expect(given.json).toMatchObject({ changed: true, grants: [{ objectId: objects["acme/website"], read: true, write: false }] });
    expect((await grant("anna", { userId: ben, objectId: objects["acme/website"], read: true })).json.changed).toBe(false);

    const mine = await api("ben", "GET", "/api/my/grants");
    expect(mine.json.grants).toEqual([
      { objectId: objects["acme/website"], object: "acme/website", source: "GitHub acme", classification: "internal", read: true, write: false, execute: false, effective: true },
    ]);

    // Eigene Rechte: Gibt es einen weiteren Admin, erweitert der sie. Sonst geht es, aber markiert.
    const carl = await person("carl", "admin", "Carl Admin");
    expect((await grant("anna", { userId: people.anna!.id, objectId: objects["acme/website"], read: true })).status).toBe(403);
    await sql`update users set active = false where id = ${carl.id}`;
    const self = await grant("anna", { userId: people.anna!.id, objectId: objects["acme/website"], read: true });
    expect(self.json.grants).toMatchObject([{ selfGranted: true }]);

    const logged = (await listAudit(sql, { category: "admin" })).filter((entry) => entry.action === "grant.changed");
    expect(logged).toHaveLength(2);
    expect(logged.find((entry) => entry.details.selfGranted)?.details).toMatchObject({ user: "Anna Admin", object: "acme/website" });
    expect(logged.find((entry) => !entry.details.selfGranted)?.details).toMatchObject({
      user: "Ben Mitarbeiter",
      from: { read: false, write: false, execute: false },
      to: { read: true, write: false, execute: false },
    });
  });

  it("liefert die Stadt: Admins und Prüfer sehen alles, Mitarbeiter nur ihr Haus und ihre Rechte", async () => {
    const full = await api("anna", "GET", "/api/city");
    expect(full.status).toBe(200);
    expect(full.json.canEdit).toBe(true);
    const [source] = full.json.sources as { name: string; health: string; healthChecks: unknown[]; objects: { name: string; canRead: boolean }[] }[];
    expect(source).toMatchObject({ name: "GitHub acme", connection: "GitHub App · acme" });
    expect(source!.healthChecks.length).toBeGreaterThan(0);
    expect(source!.objects.map((object) => [object.name, object.canRead])).toEqual(
      expect.arrayContaining([
        ["acme/website", true],
        ["acme/gehaelter", false],
        ["acme/neu", false],
      ]),
    );
    const residents = full.json.residents as { id: string; mcps: { url: string }[] }[];
    expect(residents.map((resident) => resident.id)).toEqual(expect.arrayContaining([people.anna!.id, people.ben!.id, people.paula!.id]));
    expect(residents.find((resident) => resident.id === people.ben!.id)!.mcps[0]!.url).toMatch(/\/mcp\/[0-9a-f-]{36}$/);

    const reviewer = await api("paula", "GET", "/api/city");
    expect(reviewer.json.canEdit).toBe(false);
    expect(reviewer.json.sources).toHaveLength(1);

    const own = await api("ben", "GET", "/api/city");
    expect(own.json.canEdit).toBe(false);
    expect((own.json.residents as { id: string }[]).map((resident) => resident.id)).toEqual([people.ben!.id]);
    const [visible] = own.json.sources as Record<string, unknown>[];
    expect((visible!.objects as { name: string }[]).map((object) => object.name)).toEqual(["acme/website"]);
    // Zustand und Prüfungen der Quelle sind nichts für Mitarbeiter.
    expect(visible!.healthChecks).toBeUndefined();
    expect((own.json.grants as { userId: string }[]).every((grant) => grant.userId === people.ben!.id)).toBe(true);

    expect((await api(null, "GET", "/api/city")).status).toBe(401);
  });

  it("veröffentlicht die OAuth-Metadaten und verlangt ein Token", async () => {
    const unauthenticated = await fetch(`${base}/mcp/${benMcp}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/${benMcp}"`,
    );
    expect(unauthenticated.headers.get("access-control-allow-origin")).toBe("*");

    const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp/${benMcp}`)).json();
    expect(resource).toMatchObject({ resource: `${base}/mcp/${benMcp}`, authorization_servers: [base] });
    const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(server).toMatchObject({ issuer: base, code_challenge_methods_supported: ["S256"] });

    const preflight = await fetch(`${base}/oauth/token`, { method: "OPTIONS", headers: { origin: "https://claude.ai" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("verbindet einen MCP-Client aus dem offiziellen SDK über OAuth", async () => {
    const url = new URL(`${base}/mcp/${benMcp}`);
    client = testClient();
    await expect(client.connect(mcpTransport(url, provider))).rejects.toThrow(
      UnauthorizedError,
    );
    // Der Client hat sich selbst registriert und schickt die Person zur Anmeldung.
    expect(provider.info?.client_id).toMatch(/^dtc_/);
    const authorizationUrl = provider.authorizationUrl!;
    expect(authorizationUrl.searchParams.get("resource")).toBe(url.toString());
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const authorize = await fetch(authorizationUrl, { redirect: "manual" });
    expect(authorize.status).toBe(302);
    const consentUrl = new URL(authorize.headers.get("location")!);
    expect(consentUrl.pathname).toBe("/oauth/freigabe");
    const requestId = consentUrl.searchParams.get("anfrage")!;

    // Ohne Anmeldung keine Zustimmung, und Anna kann Bens MCP nicht freigeben.
    expect((await api(null, "GET", `/api/oauth/requests/${requestId}`)).status).toBe(401);
    const asAnna = await api("anna", "GET", `/api/oauth/requests/${requestId}`);
    expect(asAnna.json.problem).toContain("gehört nicht zu Ihrem Konto");
    expect((await api("anna", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true })).status).toBe(403);

    const asBen = await api("ben", "GET", `/api/oauth/requests/${requestId}`);
    expect(asBen.json).toMatchObject({ client: { name: "Test-KI", redirectHost: "localhost:7777" }, problem: null });
    expect(asBen.json.mcp).toMatchObject({ id: benMcp, name: "Claude von Ben" });

    const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
    const redirect = new URL(decision.json.redirectTo as string);
    expect(redirect.origin + redirect.pathname).toBe("http://localhost:7777/callback");
    expect(redirect.searchParams.get("iss")).toBe(base);
    // Jede Anfrage gilt nur einmal.
    expect((await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true })).status).toBe(404);

    // Der Client prüft dabei iss gegen den Aussteller aus den Metadaten (RFC 9207).
    await mcpTransport(url, provider).finishAuth(redirect.searchParams);
    expect(provider.saved?.access_token).toMatch(/^dta_/);
    client = testClient();
    await client.connect(mcpTransport(url, provider));
  });

  it("bietet nur Lese-Werkzeuge an", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "github_get_issue",
      "github_get_pull_request",
      "github_list_files",
      "github_list_issues",
      "github_list_pull_requests",
      "github_list_repos",
      "github_read_file",
    ]);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("liest Repos, Issues und Code aus dem freigegebenen Repo", async () => {
    const repos = await client.callTool({ name: "github_list_repos", arguments: {} });
    const repoText = JSON.stringify(repos.content);
    expect(repoText).toContain("acme/website");
    expect(repoText).toContain("⚪ Intern");
    expect(repoText).not.toContain("gehaelter");
    expect(repoText).not.toContain("acme/neu");

    const issues = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } });
    const issueText = JSON.stringify(issues.content);
    expect(issueText).toContain("Impressum aktualisieren");
    expect(issueText).not.toContain("Neues Logo"); // Pull Requests gehören nicht in die Issue-Liste

    const issue = await client.callTool({ name: "github_get_issue", arguments: { repo: "ACME/Website", number: 1 } });
    expect(JSON.stringify(issue.content)).toContain("Erledige ich morgen.");

    const file = await client.callTool({ name: "github_read_file", arguments: { repo: "acme/website", path: "README.md" } });
    expect(JSON.stringify(file.content)).toContain("Hallo Welt");

    const files = await client.callTool({ name: "github_list_files", arguments: { repo: "acme/website" } });
    expect(JSON.stringify(files.content)).toContain("src/");
  });

  it("hält 🔴 gesperrte und ⬜ nicht eingestufte Repos unsichtbar, ohne GitHub zu fragen", async () => {
    for (const repo of ["acme/gehaelter", "acme/neu", "acme/gibtsnicht"]) {
      const result = await client.callTool({ name: "github_list_issues", arguments: { repo } });
      expect(result.isError, repo).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`Nicht gefunden: ${repo}`);
    }
    expect(fake.requests.some((request) => request.includes("gehaelter") || request.includes("/acme/neu"))).toBe(false);
  });

  describe("Protokoll: 2026-07-28 und 2025-11-25 am selben Endpunkt", () => {
    const MODERN_META = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "roh", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    type RpcReply = { status: number; body: { result?: Record<string, unknown>; error?: { code: number; data?: Record<string, unknown> } } };
    /** Eine Anfrage von Hand, ohne SDK. Antwortet der Server per SSE, zählt die letzte Nachricht. */
    const rpc = async (message: Record<string, unknown>, headers: Record<string, string> = {}): Promise<RpcReply> => {
      const response = await fetch(`${base}/mcp/${benMcp}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${provider.saved!.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
      });
      const raw = await response.text();
      const data = response.headers.get("content-type")?.startsWith("text/event-stream")
        ? raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).pop()!
        : raw;
      return { status: response.status, body: JSON.parse(data) };
    };
    const modern = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
      rpc(
        { method, params: { ...params, _meta: MODERN_META } },
        { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers },
      );

    it("der Test-Client spricht die eingestellte Version", () => {
      expect(client.getProtocolEra()).toBe(TEST_ERA);
    });

    it("beantwortet server/discover privat und ohne Zwischenspeicher", async () => {
      const reply = await modern("server/discover");
      expect(reply.status).toBe(200);
      expect(reply.body.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private", capabilities: { tools: {} } });
      // Hier stehen nur Versionen mit Angaben pro Anfrage; 2025 läuft daneben über initialize (siehe unten).
      expect(reply.body.result!.supportedVersions).toEqual(["2026-07-28"]);
      expect(reply.body.result!._meta).toMatchObject({ "io.modelcontextprotocol/serverInfo": { name: "data-town" } });
    });

    it("liefert die Werkzeuge in fester Reihenfolge, nur für diesen Client", async () => {
      const first = await modern("tools/list");
      const second = await modern("tools/list");
      expect(first.body.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
      const names = (first.body.result!.tools as { name: string }[]).map((tool) => tool.name);
      expect((second.body.result!.tools as { name: string }[]).map((tool) => tool.name)).toEqual(names);
      expect([...names].sort()).toEqual((await client.listTools()).tools.map((tool) => tool.name).sort());
    });

    it("lehnt Kopfzeilen ab, die nicht zum Inhalt passen, bevor ein Werkzeug läuft", async () => {
      const before = fake.requests.length;
      const logged = (await listAudit(sql, { category: "mcp", limit: 500 })).length;
      const mismatch = await modern(
        "tools/call",
        { name: "github_list_repos", arguments: {} },
        { "mcp-name": "github_read_file" },
      );
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error?.code).toBe(-32020);
      const missingName = await modern("tools/call", { name: "github_list_repos", arguments: {} });
      expect(missingName.status).toBe(400);
      expect(missingName.body.error?.code).toBe(-32020);
      const missingMethod = await rpc(
        { method: "tools/list", params: { _meta: MODERN_META } },
        { "mcp-protocol-version": "2026-07-28" },
      );
      expect(missingMethod.status).toBe(400);
      expect(missingMethod.body.error?.code).toBe(-32020);
      expect(fake.requests.length).toBe(before);
      expect((await listAudit(sql, { category: "mcp", limit: 500 })).length).toBe(logged);

      const ok = await modern("tools/call", { name: "github_list_repos", arguments: {} }, { "mcp-name": "github_list_repos" });
      expect(ok.status).toBe(200);
      expect(ok.body.result).toMatchObject({ resultType: "complete" });
      expect(JSON.stringify(ok.body.result!.content)).toContain("acme/website");
    });

    it("nennt bei unbekannter Version die unterstützten", async () => {
      const reply = await rpc(
        { method: "tools/list", params: { _meta: { ...MODERN_META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } } },
        { "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" },
      );
      expect(reply.status).toBe(400);
      expect(reply.body.error?.code).toBe(-32022);
      expect(reply.body.error?.data?.supported).toEqual(["2026-07-28"]);
    });

    it("bedient ältere Clients weiter über initialize", async () => {
      const reply = await rpc(
        {
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "alt", version: "1" } },
        },
        { "mcp-protocol-version": "2025-11-25" },
      );
      expect(reply.status).toBe(200);
      expect(reply.body.result).toMatchObject({ protocolVersion: "2025-11-25", serverInfo: { name: "data-town", icons: [{ mimeType: "image/png", sizes: ["96x96"] }] } });
      expect(reply.body.result!.resultType).toBeUndefined();
    });

    it("liest Version und Client fürs Betriebslog aus beiden Formen", () => {
      expect(protocolInfo({}, { method: "tools/list", params: { _meta: MODERN_META } })).toEqual({
        method: "tools/list",
        era: "2026",
        protocolVersion: "2026-07-28",
        clientName: "roh",
        clientVersion: "1",
      });
      expect(
        protocolInfo({}, { method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-ai", version: "0.1" } } }),
      ).toEqual({ method: "initialize", era: "2025", protocolVersion: "2025-06-18", clientName: "claude-ai", clientVersion: "0.1" });
      expect(protocolInfo({ "mcp-protocol-version": "2025-11-25" }, { method: "tools/call" })).toMatchObject({
        era: "2025",
        protocolVersion: "2025-11-25",
        clientName: undefined,
      });
    });
  });

  it("schreibt jeden Aufruf ins Log, ohne Inhalte", async () => {
    const entries = await listAudit(sql, { category: "mcp", limit: 50 });
    const connected = entries.find((entry) => entry.action === "mcp.connected");
    expect(connected).toMatchObject({ actorLabel: "Ben Mitarbeiter", targetId: benMcp, details: { client: "Test-KI" } });

    const calls = entries.filter((entry) => entry.action === "mcp.tool_call");
    expect(calls).toHaveLength(9); // davon einer von Hand im Protokoll-Test
    const blocked = calls.find((entry) => entry.details.object === "acme/gehaelter");
    expect(blocked?.details).toMatchObject({ outcome: "blocked", reason: "object_not_released", classification: "blocked" });
    const unknown = calls.find((entry) => entry.details.reason === "object_unknown");
    expect(unknown?.details).toMatchObject({ outcome: "blocked" });
    // Der gefragte Name steht nicht im Log.
    expect(JSON.stringify(entries)).not.toContain("gibtsnicht");
    // Gelesene Datei: SHA statt Pfad.
    expect(calls.find((entry) => entry.details.tool === "github_read_file" && entry.details.outcome === "allowed")?.details.refs).toEqual([`blob:${"f".repeat(40)}`]);
    expect(JSON.stringify(calls)).not.toContain("README");
    const read = calls.find((entry) => entry.details.tool === "github_get_issue");
    expect(read?.details).toMatchObject({
      outcome: "allowed",
      mcp: "Claude von Ben",
      client: "Test-KI",
      action: "issues.read",
      object: "acme/website",
      params: { number: 1 },
      refs: ["issue#1"],
      results: 1,
    });
    expect(JSON.stringify(entries)).not.toContain("Erledige ich morgen");
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true });
  });

  it("sperrt ein Repo sofort, wenn die Person das Recht verliert", async () => {
    const ben = people.ben!.id;
    await api("anna", "PUT", "/api/admin/grants", { userId: ben, objectId: objects["acme/website"], read: false });
    const repos = await client.callTool({ name: "github_list_repos", arguments: {} });
    expect(JSON.stringify(repos.content)).toContain("Keine Ergebnisse");
    const issues = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } });
    expect(issues.isError).toBe(true);
    const [last] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(last?.details).toMatchObject({ outcome: "blocked", reason: "not_granted", object: "acme/website" });
    await api("anna", "PUT", "/api/admin/grants", { userId: ben, objectId: objects["acme/website"], read: true });
    expect((await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } })).isError).toBeFalsy();
  });

  it("bindet das Token an genau einen MCP", async () => {
    const response = await fetch(`${base}/mcp/${annaMcp}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${provider.saved!.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(401);
  });

  it("zeigt die Verbindung und trennt sie auf Wunsch", async () => {
    const mine = await api("ben", "GET", "/api/my/mcps");
    const [mcp] = mine.json.mcps as { connectionList: { id: string; clientName: string }[]; lastUsedAt: string | null }[];
    expect(mcp!.connectionList).toHaveLength(1);
    expect(mcp!.connectionList[0]!.clientName).toBe("Test-KI");
    expect(mcp!.lastUsedAt).not.toBeNull();
  });

  it("rotiert Erneuerungs-Tokens; ein zweimal benutztes trennt die Verbindung", async () => {
    const refresh = async (token: string) =>
      fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: provider.info!.client_id }),
      });
    const first = provider.saved!.refresh_token!;
    const renewed = await refresh(first);
    expect(renewed.status).toBe(200);
    const tokens = (await renewed.json()) as OAuthTokens;
    expect(tokens.refresh_token).not.toBe(first);

    const reused = await refresh(first);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
    const after = await refresh(tokens.refresh_token!);
    expect(after.status).toBe(400);
    expect((await listAudit(sql, { category: "mcp" })).some((entry) => entry.action === "mcp.token_reuse")).toBe(true);
  });

  it("sperrt alle MCPs eines deaktivierten Mitarbeiters sofort", async () => {
    // Neu verbinden (die alte Verbindung ist getrennt).
    provider.saved = undefined;
    const url = new URL(`${base}/mcp/${benMcp}`);
    await expect(testClient("t").connect(mcpTransport(url, provider))).rejects.toThrow(UnauthorizedError);
    const consent = new URL((await fetch(provider.authorizationUrl!, { redirect: "manual" })).headers.get("location")!);
    const decision = await api("ben", "POST", `/api/oauth/requests/${consent.searchParams.get("anfrage")}/decision`, { approve: true });
    await mcpTransport(url, provider).finishAuth(new URL(decision.json.redirectTo as string).searchParams);
    const fresh = testClient("t");
    await fresh.connect(mcpTransport(url, provider));
    await fresh.listTools();

    expect((await api("anna", "PATCH", `/api/admin/users/${people.ben!.id}`, { active: false })).status).toBe(200);
    const blocked = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${provider.saved!.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(blocked.status).toBe(401);
  });

  it("meldet mehr Rechte als vorgesehen und markiert verschwundene Repos", async () => {
    fake.state.permissions = { ...fake.state.permissions, issues: "write" };
    fake.state.repos = fake.state.repos.filter((repo) => repo.full_name !== "acme/neu");
    const sync = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(sync.json.result).toMatchObject({ health: "red", missing: ["acme/neu"] });
    const source = sync.json.source as { healthChecks: { id: string; status: string; message: string }[]; missingCount: number };
    expect(source.healthChecks.find((check) => check.id === "permissions")).toMatchObject({ status: "red" });
    expect(source.missingCount).toBe(1);
    const synced = (await listAudit(sql, { category: "admin" })).find((entry) => entry.action === "source.synced");
    expect(synced?.details).toMatchObject({ missing: ["acme/neu"], health: { from: "green", to: "red" } });
  });

  it("liefert „Änderungen seit …“ für ein Repo", async () => {
    const source = (await sourceInfo(sql, sourceId))!;
    const [object] = await sql<{ id: string }[]>`select id from source_objects where name = 'acme/website'`;
    const ctx = connectorContext({ sql, vault: deps.vault, logger: silentLogger, fetch: deps.fetch }, source);
    const changes = await githubConnector.changesSince!(
      ctx,
      {
        id: object!.id,
        sourceId,
        externalId: "11",
        kind: "repo",
        name: "acme/website",
        metadata: { installationId: 1 },
        classification: "internal",
        missingSince: null,
      },
      new Date("2026-12-05T00:00:00Z"),
    );
    expect(changes).toEqual([
      { id: "issue#1", kind: "updated", at: "2026-12-10T10:00:00Z" },
      { id: "pr#2", kind: "updated", at: "2026-12-10T10:00:00Z" },
    ]);
  });

  it("richtet eine GitHub App über das Manifest ein", async () => {
    const start = await api("anna", "POST", "/api/admin/sources/github/manifest", { name: "GitHub privat", organization: "acme" });
    expect(start.json.action).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/);
    const manifest = JSON.parse(start.json.manifest as string) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      redirect_url: `${base}/api/sources/github/manifest-callback`,
      public: false,
      default_permissions: { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
    });
    const state = new URL(start.json.action as string).searchParams.get("state")!;

    const wrongState = await api("anna", "GET", `/api/sources/github/manifest-callback?code=manifest-code&state=falsch`);
    expect(wrongState.headers.get("location")).toContain("/admin/quellen?fehler=");

    const callback = await api("anna", "GET", `/api/sources/github/manifest-callback?code=manifest-code&state=${state}`);
    expect(callback.status).toBe(302);
    const location = callback.headers.get("location")!;
    expect(location).toMatch(new RegExp(`^${base}/admin/quellen/[0-9a-f-]{36}\\?installieren=1$`));
    expect(String(manifest.setup_url)).toBe(location.split("?")[0]);
    const sources = await api("anna", "GET", "/api/admin/sources");
    expect((sources.json.sources as { name: string }[]).map((s) => s.name)).toContain("GitHub privat");
  });
});

describe("OAuth-Server: Fehlerfälle", () => {
  it("lehnt unsichere redirect_uris bei der Registrierung ab", async () => {
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "nicht-url"]) {
      const response = await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [uri], client_name: "x" }),
      });
      expect(response.status, uri).toBe(400);
    }
  });

  it("verlangt PKCE und leitet unbekannte Clients nicht weiter", async () => {
    const registered = (await (
      await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" }),
      })
    ).json()) as { client_id: string };

    const noPkce = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${registered.client_id}&state=abc`,
      { redirect: "manual" },
    );
    const location = new URL(noPkce.headers.get("location")!);
    expect(location.origin).toBe("https://claude.ai");
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("state")).toBe("abc");

    const unknown = await fetch(`${base}/oauth/authorize?response_type=code&client_id=unbekannt`, { redirect: "manual" });
    expect(unknown.headers.get("location")).toBe(`${base}/oauth/fehler?grund=client`);

    const wrongRedirect = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${registered.client_id}&redirect_uri=https://evil.example/cb`,
      { redirect: "manual" },
    );
    expect(wrongRedirect.headers.get("location")).toBe(`${base}/oauth/fehler?grund=redirect_uri`);

    const badCode = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "x", code_verifier: "y", client_id: registered.client_id }),
    });
    expect(badCode.status).toBe(400);
    expect(await badCode.json()).toMatchObject({ error: "invalid_grant" });
  });
});
