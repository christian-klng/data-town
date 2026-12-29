import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { networkAllowed, normalizeNetwork } from "../src/safety/networks.js";
import { buildServer } from "../src/web/server.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M12 „Nur aus bestimmten Netzen“ (KONZEPT.md, Abschnitt 9): Ein MCP nimmt Aufrufe nur von eingetragenen Adressen
 * an, auch beim Einlösen von Datei-Adressen. Eine vom Client gefälschte Kopfzeile hilft nicht.
 */

describe("Netze prüfen", () => {
  it("vereinheitlicht gültige Angaben und lehnt ungültige ab", () => {
    expect(normalizeNetwork(" 203.0.113.7 ")).toBe("203.0.113.7");
    expect(normalizeNetwork("203.0.113.7/32")).toBe("203.0.113.7");
    expect(normalizeNetwork("203.0.113.0/24")).toBe("203.0.113.0/24");
    expect(normalizeNetwork("2001:DB8::/32")).toBe("2001:db8::/32");
    for (const bad of ["", "firma.de", "203.0.113", "203.0.113.0/33", "203.0.113.0/", "0.0.0.0/0", "::/0", "1.2.3.4/8/8", "fe80::1%en0"]) {
      expect(normalizeNetwork(bad), bad).toBeNull();
    }
  });

  it("vergleicht IPv4, IPv6 und IPv4 auf IPv6-Sockets", () => {
    const networks = ["203.0.113.0/24", "198.51.100.7", "2001:db8::/32"];
    for (const good of ["203.0.113.200", "::ffff:203.0.113.200", "198.51.100.7", "2001:db8:1::5"]) expect(networkAllowed(networks, good), good).toBe(true);
    for (const bad of ["203.0.114.1", "198.51.100.8", "2001:db9::1", "", "unknown"]) expect(networkAllowed(networks, bad), bad).toBe(false);
    expect(networkAllowed([], "192.0.2.1")).toBe(true);
  });
});

describe("M12: MCP nur aus bestimmten Netzen", () => {
  const sql = testDb();
  let cloud: FakeNextcloud;
  let app: ReturnType<typeof buildServer>;
  let base = "";
  let mcpId = "";
  let client: Client;
  let token = "";
  const people: Record<string, { id: string; cookie: string }> = {};

  async function person(key: string, role: "admin" | "mitarbeiter", name: string) {
    const [row] = await sql<{ id: string }[]>`
      insert into users (email, display_name, role, password_hash)
      values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
    people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
  }

  async function api(who: string, method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { origin: base, cookie: people[who]!.cookie };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  }

  const rules = (extra: Record<string, unknown> = {}) => ({ rules: { maxRecords: null, maxWritesPerHour: null, workingHours: null, ...extra } });
  const setNetworks = (allowedNetworks: string[]) => api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, rules({ allowedNetworks }));
  /** Roher Aufruf wie über den Proxy: Die letzte Adresse in X-Forwarded-For hat der Proxy eingetragen. */
  const raw = (forwardedFor: string | null, bearer: string | null = token) =>
    fetch(`${base}/mcp/${mcpId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
  const blockedEntries = () => sql<{ actor_label: string; details: Record<string, unknown> }[]>`
    select actor_label, details from audit_log where action = 'mcp.network_blocked' order by id`;

  beforeAll(async () => {
    cloud = await startFakeNextcloud();
    cloud.add("Projekte", { dir: true, permissions: "RGDNVCK" });
    cloud.add("Projekte/Notiz.txt", { content: "Notiz", permissions: "RGDNVW" });
    await resetDatabase(sql);
    await migrate(sql);
    await customAccessByDefault(sql);
    await sql`update setup_state set completed_at = now()`;
    const deps = testDeps(sql);
    app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    deps.config.PUBLIC_URL = base;
    await person("anna", "admin", "Anna Admin");
    await person("ben", "mitarbeiter", "Ben Mitarbeiter");

    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD, accessLevel: "draft" });
    const sourceId = (created.json.source as { id: string }).id;
    const [folder] = await sql<{ id: string }[]>`select id from source_objects where source_id = ${sourceId} and name = 'Projekte'`;
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [folder!.id], classification: "internal" });
    await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: folder!.id, level: "draft" });
    const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "OpenCode", template: "read_draft" });
    mcpId = (mcp.json.mcp as { id: string }).id;
    const connected = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    });
    client = connected.client;
    token = connected.provider.saved!.access_token;
  });

  afterAll(async () => {
    await app.close();
    await cloud.close();
    await sql.end();
  });

  it("ist ohne Eintrag von überall erreichbar", async () => {
    expect((await raw(null)).status).toBe(200);
    expect((await raw("192.0.2.99")).status).toBe(200);
  });

  it("speichert Netze einheitlich, lehnt ungültige ab und protokolliert die Änderung", async () => {
    const bad = await setNetworks(["203.0.113.0/24", "firma.de"]);
    expect(bad.status).toBe(400);
    expect(bad.json.message).toContain("„firma.de“ ist keine gültige Adresse");
    expect((await setNetworks(["0.0.0.0/0"])).status).toBe(400);
    const saved = await setNetworks([" 203.0.113.0/24", "203.0.113.0/24", "198.51.100.7/32"]);
    expect(saved.json.mcp).toMatchObject({ allowedNetworks: ["203.0.113.0/24", "198.51.100.7"] });
    const [entry] = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where action = 'mcp.rules_changed' order by id desc limit 1`;
    expect(entry!.details).toMatchObject({ from: { allowedNetworks: [] }, to: { allowedNetworks: ["203.0.113.0/24", "198.51.100.7"] } });
  });

  it("nimmt Aufrufe nur aus den Netzen an und nennt den Grund", async () => {
    expect((await raw("203.0.113.50")).status).toBe(200);
    expect((await raw("198.51.100.7")).status).toBe(200);
    const blocked = await raw("192.0.2.99");
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ error: "network_not_allowed", message: expect.stringContaining("Der Aufruf kam von 192.0.2.99.") });
    // Ohne Proxy zählt die Adresse der Verbindung (hier 127.0.0.1).
    await expect(client.listTools()).rejects.toThrow();
  });

  it("lässt sich von einer gefälschten Kopfzeile nicht täuschen", async () => {
    // Der Client schickt eine erlaubte Adresse mit, der Proxy hängt die echte an.
    expect((await raw("203.0.113.50, 192.0.2.99")).status).toBe(403);
  });

  it("protokolliert nur Aufrufe mit gültigem Token, ohne die Adresse", async () => {
    const before = (await blockedEntries()).length;
    expect(before).toBeGreaterThan(0);
    expect((await raw("192.0.2.99", null)).status).toBe(403);
    expect((await raw("192.0.2.99", "falsch")).status).toBe(403);
    const entries = await blockedEntries();
    expect(entries).toHaveLength(before);
    expect(entries.at(-1)).toMatchObject({ actor_label: "Ben Mitarbeiter", details: { mcp: "OpenCode", outcome: "blocked", reason: "network_not_allowed" } });
    expect(JSON.stringify(entries)).not.toContain("192.0.2.99");
  });

  it("behält die Netze, wenn eine Regeländerung sie nicht nennt", async () => {
    const saved = await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, rules({ maxRecords: 10 }));
    expect(saved.json.mcp).toMatchObject({ maxRecords: 10, allowedNetworks: ["203.0.113.0/24", "198.51.100.7"] });
  });

  it("prüft das Netz auch beim Einlösen einer Datei-Adresse", async () => {
    await setNetworks(["127.0.0.1"]);
    const link = async () => {
      const result = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Notiz.txt" } });
      return /Adresse[^:]*: (\S+)/.exec((result.content as { text: string }[])[0]!.text)![1]!;
    };
    const blocked = await fetch(await link(), { headers: { "x-forwarded-for": "192.0.2.99" } });
    expect(blocked.status).toBe(403);
    const [entry] = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where action = 'mcp.file_transfer' order by id desc limit 1`;
    expect(entry!.details).toMatchObject({ outcome: "blocked", reason: "network_not_allowed" });
    const allowed = await fetch(await link());
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe("Notiz");
  });

  it("ist nach dem Leeren wieder von überall erreichbar", async () => {
    expect((await setNetworks([])).json.mcp).toMatchObject({ allowedNetworks: [] });
    expect((await raw("192.0.2.99")).status).toBe(200);
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });
});
