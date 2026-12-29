import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OAuthCredentials } from "../src/access/oauth.js";
import { listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { CLIENT, startFakeProviders, type FakeProviders } from "./fake-oauth-providers.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M10 „OAuth-Quellen“ Ende-zu-Ende: Ein Admin meldet Notion, Miro und MS Teams mit seiner eigenen OAuth-App an,
 * data-town legt die Objekte gesperrt an, erneuert Tokens selbst (nacheinander) und meldet widerrufene Zugänge mit
 * „Neu verbinden“. Ein MCP liest nur freigegebene Objekte, 🔴 bleibt unsichtbar.
 */

const sql = testDb();
let providers: FakeProviders;
let app: ReturnType<typeof buildServer>;
let deps: ReturnType<typeof testDeps>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: "admin" | "mitarbeiter", name: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")})
    returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base, cookie: people[who]!.cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json, location: response.headers.get("location") };
}

/** Zustimmung bei Microsoft: Code-Challenge und verlangte Scopes merken. */
function consentAt(authorize: URL) {
  providers.microsoft.challenge = authorize.searchParams.get("code_challenge");
  providers.microsoft.granted = authorize.searchParams.get("scope")!.split(" ");
}

/** Anmeldung beim Anbieter: Start, „Zustimmen“ beim Anbieter (Code), Rückleitung. Liefert die Weiterleitung. */
async function connect(kind: string, code: string, body: Record<string, unknown> = {}, who = "anna") {
  const started = await api(who, "POST", `/api/admin/sources/oauth/${kind}/start`, { name: kind, clientId: CLIENT.id, clientSecret: CLIENT.secret, ...body });
  expect(started.status).toBe(200);
  const authorize = new URL(started.json.url as string);
  if (kind === "teams") consentAt(authorize);
  const state = authorize.searchParams.get("state")!;
  const callback = await api(who, "GET", `/api/sources/oauth/callback?code=${code}&state=${encodeURIComponent(state)}`);
  return { authorize, callback };
}

const sourceIdFrom = (location: string | null) => location!.split("/admin/quellen/")[1]!;
const text = (result: Record<string, unknown>) => JSON.stringify(result.content);

async function objectsOf(sourceId: string) {
  const rows = await sql<{ id: string; name: string; kind: string; classification: string; parent_id: string | null }[]>`
    select id, name, kind, classification, parent_id from source_objects where source_id = ${sourceId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row]));
}

async function credentialsOf(sourceId: string): Promise<OAuthCredentials> {
  const [row] = await sql<{ credentials_enc: string }[]>`select credentials_enc from sources where id = ${sourceId}`;
  return JSON.parse(deps.vault.decrypt(row!.credentials_enc)) as OAuthCredentials;
}

async function expireToken(sourceId: string) {
  const credentials = { ...(await credentialsOf(sourceId)), expiresAt: new Date(Date.now() - 1000).toISOString() };
  await sql`update sources set credentials_enc = ${deps.vault.encrypt(JSON.stringify(credentials))} where id = ${sourceId}`;
}

const grant = (userId: string, objectId: string, level: string | null) => api("anna", "PUT", "/api/admin/grants", { userId, objectId, level });
const classify = (ids: string[], classification: string) => api("anna", "POST", "/api/admin/objects/classify", { ids, classification });

async function mcpFor(who: string, template = "read_only"): Promise<Client> {
  const created = await api("anna", "POST", "/api/admin/mcps", { userId: people[who]!.id, name: `KI ${Math.random()}`, template });
  const mcpId = (created.json.mcp as { id: string }).id;
  const { client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
    const decision = await api(who, "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
    return decision.json.redirectTo as string;
  });
  return client;
}

beforeAll(async () => {
  providers = startFakeProviders();
  providers.notion.items.push(
    { object: "page", id: "1111aaaa-0000-0000-0000-000000000001", title: "Wiki", parent: { type: "workspace" }, blocks: [
      { type: "heading_1", text: "Willkommen" },
      { type: "paragraph", text: "Unser Wissen an einem Ort." },
      { type: "child_page", title: "Onboarding" },
      { type: "child_page", title: "Gehälter" },
    ] },
    { object: "page", id: "1111aaaa-0000-0000-0000-000000000002", title: "Onboarding", parent: { type: "page_id", page_id: "1111aaaa-0000-0000-0000-000000000001" }, blocks: [{ type: "to_do", text: "Laptop abholen" }] },
    { object: "page", id: "1111aaaa-0000-0000-0000-000000000003", title: "Gehälter", parent: { type: "page_id", page_id: "1111aaaa-0000-0000-0000-000000000001" }, blocks: [{ type: "paragraph", text: "Gehalt Anna: geheim" }] },
    { object: "database", id: "1111aaaa-0000-0000-0000-000000000004", title: "Kunden", parent: { type: "page_id", page_id: "1111aaaa-0000-0000-0000-000000000001" } },
    { object: "page", id: "1111aaaa-0000-0000-0000-000000000005", title: "ACME GmbH", parent: { type: "database_id", database_id: "1111aaaa-0000-0000-0000-000000000004" }, properties: { Ansprechpartner: "Max Muster" }, blocks: [{ type: "paragraph", text: "Rahmenvertrag bis 2027." }] },
    { object: "page", id: "1111aaaa-0000-0000-0000-000000000006", title: "Projekte/2027", parent: { type: "workspace" }, blocks: [] },
  );
  providers.miro.boards.push(
    { id: "board-1", name: "Roadmap", items: [
      { id: "f1", type: "frame", data: { title: "Q1" }, position: { x: 0, y: 0 }, geometry: { width: 800, height: 600 } },
      { id: "s1", type: "sticky_note", data: { content: "<p>Notion anbinden</p>" }, parent: { id: "f1" }, position: { x: 400, y: 110 }, geometry: { width: 200, height: 200 } },
      { id: "s3", type: "sticky_note", data: { content: "Zuerst" }, parent: { id: "f1" }, position: { x: 100, y: 100 }, geometry: { width: 200, height: 200 } },
      { id: "i1", type: "image", data: {}, position: { x: 900, y: 50 } },
      { id: "t1", type: "text", data: { content: "Ziele &amp; Ideen" } },
    ] },
    { id: "board-2", name: "Personalplanung", items: [{ id: "s2", type: "sticky_note", data: { content: "Kündigung Ben" } }] },
  );
  providers.microsoft.teams.push({
    id: "team-a",
    displayName: "Vertrieb",
    channels: [
      { id: "ch-1", displayName: "Allgemein", messages: [{ id: "m1", author: "Mia", html: "<p>Angebot für <b>ACME</b> ist raus.</p>" }] },
      { id: "ch-2", displayName: "Betriebsrat", messages: [{ id: "m2", author: "Paul", html: "Vertraulich" }] },
    ],
  });

  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  deps = { ...testDeps(sql), fetch: providers.fetch };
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
  await sql.end();
});

describe("M10: Anmelden per OAuth", () => {
  it("nennt die Rückleitungs-Adresse und kennt nur OAuth-Quellen", async () => {
    expect((await api("anna", "GET", "/api/admin/sources/oauth")).json).toEqual({ redirectUri: `${base}/api/sources/oauth/callback` });
    expect((await api("anna", "POST", "/api/admin/sources/oauth/nextcloud/start", { name: "x", clientId: "a", clientSecret: "b" })).status).toBe(404);
    expect((await api("ben", "POST", "/api/admin/sources/oauth/notion/start", { name: "x", clientId: "a", clientSecret: "b" })).status).toBe(403);
  });

  it("legt keine Quelle an, wenn die Anmeldung abgebrochen wird, abgelaufen ist oder der Code nicht stimmt", async () => {
    const started = await api("anna", "POST", "/api/admin/sources/oauth/notion/start", { name: "Notion", clientId: CLIENT.id, clientSecret: CLIENT.secret });
    const state = new URL(started.json.url as string).searchParams.get("state")!;
    const denied = await api("anna", "GET", `/api/sources/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    expect(denied.location).toContain("/admin/quellen?fehler=");
    // Derselbe state gilt nur einmal.
    const again = await api("anna", "GET", `/api/sources/oauth/callback?code=notion-code&state=${encodeURIComponent(state)}`);
    expect(decodeURIComponent(again.location!)).toContain("abgelaufen");
    const wrong = await connect("notion", "falscher-code");
    expect(decodeURIComponent(wrong.callback.location!)).toContain("invalid_grant");
    expect(await sql`select id from sources`).toHaveLength(0);
  });
});

describe("M10: Notion", () => {
  let sourceId = "";
  let objects: Awaited<ReturnType<typeof objectsOf>> = {};
  let client: Client;

  it("meldet sich mit der eigenen Integration an und übernimmt Seiten und Datenbanken als Baum, gesperrt", async () => {
    const { authorize, callback } = await connect("notion", "notion-code");
    expect(authorize.origin + authorize.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(authorize.searchParams.get("owner")).toBe("user");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${base}/api/sources/oauth/callback`);
    expect(callback.status).toBe(302);
    sourceId = sourceIdFrom(callback.location);

    objects = await objectsOf(sourceId);
    expect(Object.keys(objects).sort()).toEqual(["Projekte-2027", "Wiki", "Wiki/Gehälter", "Wiki/Kunden", "Wiki/Onboarding"]);
    expect(objects["Wiki/Kunden"]).toMatchObject({ kind: "database", parent_id: objects.Wiki!.id });
    expect(Object.values(objects).every((object) => object.classification === "unclassified")).toBe(true);

    const [source] = await sql<{ config: { account: string }; access_level: string; health_status: string }[]>`
      select config, access_level, health_status from sources where id = ${sourceId}`;
    expect(source).toMatchObject({ config: { account: "Firma Wiki" }, access_level: "read", health_status: "green" });
    // Notion geht höchstens bis ✏️, ⚡ gibt die Quelle nicht her.
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" })).status).toBe(400);

    // Secret und Tokens stehen nur verschlüsselt in der Datenbank, nie im Log.
    expect(await credentialsOf(sourceId)).toMatchObject({ clientId: CLIENT.id, clientSecret: CLIENT.secret, accessToken: "notion-access-1" });
    const dump = JSON.stringify(await sql`select * from sources`) + JSON.stringify(await listAudit(sql, {}));
    expect(dump).not.toContain(CLIENT.secret);
    expect(dump).not.toContain("notion-access-1");
    expect(await sql`select 1 from oauth_source_states`).toHaveLength(0);
  });

  it("liest nur freigegebene Seiten; eine 🔴-Unterseite bleibt unsichtbar, auch in der Suche", async () => {
    await classify([objects.Wiki!.id], "internal");
    await classify([objects["Wiki/Gehälter"]!.id], "blocked");
    await classify([objects["Wiki/Kunden"]!.id], "personal");
    expect((await grant(people.ben!.id, objects.Wiki!.id, "read")).status).toBe(200);
    client = await mcpFor("ben");
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["notion_list_pages", "notion_read_entry", "notion_read_page", "notion_search"]);

    const list = text(await client.callTool({ name: "notion_list_pages", arguments: {} }));
    expect(list).toContain("Wiki/Onboarding");
    expect(list).toContain("Wiki/Kunden");
    expect(list).not.toContain("Gehälter");
    expect(list).not.toContain("Projekte");

    const wiki = text(await client.callTool({ name: "notion_read_page", arguments: { page: "Wiki" } }));
    expect(wiki).toContain("Unser Wissen an einem Ort.");
    expect(wiki).toContain("Unterseite: Wiki/Onboarding");
    expect(wiki).not.toContain("Gehälter");

    const before = providers.requests.length;
    const blocked = await client.callTool({ name: "notion_read_page", arguments: { page: "Wiki/Gehälter" } });
    expect(blocked.isError).toBe(true);
    expect(providers.requests.slice(before)).toEqual([]);

    expect(text(await client.callTool({ name: "notion_search", arguments: { query: "Gehälter" } }))).toContain("Keine Ergebnisse");
    expect(text(await client.callTool({ name: "notion_search", arguments: { query: "Onboarding" } }))).toContain("Wiki/Onboarding");
  });

  it("liest Datenbanken mit ihren Einträgen, aber nur Einträge genau dieser Datenbank", async () => {
    const table = text(await client.callTool({ name: "notion_read_page", arguments: { page: "Wiki/Kunden" } }));
    expect(table).toContain("ACME GmbH");
    expect(table).toContain("Max Muster");
    expect(table).toContain("Personenbezogen");
    const found = text(await client.callTool({ name: "notion_search", arguments: { query: "ACME" } }));
    expect(found).toContain("Eintrag in Wiki/Kunden");

    const entry = text(await client.callTool({ name: "notion_read_entry", arguments: { database: "Wiki/Kunden", entry: "1111aaaa-0000-0000-0000-000000000005" } }));
    expect(entry).toContain("Rahmenvertrag bis 2027.");
    // Eine Seite, die kein Eintrag dieser Datenbank ist (hier die gesperrte Gehaltsseite), bleibt unsichtbar.
    const foreign = await client.callTool({ name: "notion_read_entry", arguments: { database: "Wiki/Kunden", entry: "1111aaaa-0000-0000-0000-000000000003" } });
    expect(foreign.isError).toBe(true);
    expect(text(foreign)).not.toContain("geheim");
  });

  it("erneuert ein abgelaufenes Token genau einmal, auch bei gleichzeitigen Aufrufen", async () => {
    await expireToken(sourceId);
    const refreshes = providers.notion.tokens.refreshes;
    const results = await Promise.all([1, 2, 3].map(() => client.callTool({ name: "notion_read_page", arguments: { page: "Wiki/Onboarding" } })));
    for (const result of results) expect(text(result)).toContain("Laptop abholen");
    expect(providers.notion.tokens.refreshes).toBe(refreshes + 1);
    const credentials = await credentialsOf(sourceId);
    expect(Date.parse(credentials.expiresAt!)).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
  });

  it("setzt die Quelle bei widerrufenem Zugang auf 🔴 „Neu verbinden“ und verbindet mit derselben App neu", async () => {
    providers.notion.tokens.revoked = true;
    await expireToken(sourceId);
    const failed = await client.callTool({ name: "notion_read_page", arguments: { page: "Wiki" } });
    expect(failed.isError).toBe(true);
    const [broken] = await sql<{ health_status: string; health_checks: { message: string }[] }[]>`
      select health_status, health_checks from sources where id = ${sourceId}`;
    expect(broken!.health_status).toBe("red");
    expect(broken!.health_checks[0]!.message).toContain("Neu verbinden");

    providers.notion.tokens.revoked = false;
    const started = await api("anna", "POST", `/api/admin/sources/${sourceId}/reconnect`);
    const authorize = new URL(started.json.url as string);
    expect(authorize.searchParams.get("client_id")).toBe(CLIENT.id);
    const callback = await api("anna", "GET", `/api/sources/oauth/callback?code=notion-code&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`);
    expect(sourceIdFrom(callback.location)).toBe(sourceId);
    const [fixed] = await sql<{ health_status: string }[]>`select health_status from sources where id = ${sourceId}`;
    expect(fixed!.health_status).toBe("green");
    expect(text(await client.callTool({ name: "notion_read_page", arguments: { page: "Wiki" } }))).toContain("Willkommen");
    // Einstufung und Rechte bleiben beim Neu-Verbinden erhalten.
    expect((await objectsOf(sourceId))["Wiki/Gehälter"]!.classification).toBe("blocked");
    const [audit] = await listAudit(sql, { limit: 50 }).then((entries) => entries.filter((entry) => entry.action === "source.reconnected"));
    expect(audit).toBeDefined();
  });
});

describe("✏️ bei Notion", () => {
  const WIKI = "1111aaaa-0000-0000-0000-000000000001";
  const KUNDEN = "1111aaaa-0000-0000-0000-000000000004";
  const ACME = "1111aaaa-0000-0000-0000-000000000005";
  let sourceId = "";
  let objects: Awaited<ReturnType<typeof objectsOf>> = {};
  let client: Client;
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const writeTools = async () => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => /create|append/.test(name)).sort();

  it("bietet Schreiben erst an, wenn Quelle, Person und MCP es erlauben", async () => {
    providers.notion.items.find((item) => item.id === KUNDEN)!.schema = {
      Firma: { type: "title", title: {} },
      Status: { type: "status", status: { options: [{ name: "Offen" }] } },
    };
    const [source] = await sql<{ id: string }[]>`select id from sources where kind = 'notion'`;
    sourceId = source!.id;
    objects = await objectsOf(sourceId);
    client = await mcpFor("ben", "read_draft");
    expect(await writeTools()).toEqual([]);
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "draft" })).status).toBe(200);
    expect(await writeTools()).toEqual([]);
    expect((await grant(people.ben!.id, objects.Wiki!.id, "draft")).status).toBe(200);
    expect(await writeTools()).toEqual(["notion_append", "notion_create_entry", "notion_create_page"]);
  });

  it("legt eine Unterseite mit Fußzeile an; sie erbt die Einstufung", async () => {
    const created = await call("notion_create_page", { parent: "Wiki", title: "Protokoll", content: "# Heute\n- Punkt" });
    expect(created.isError).toBeFalsy();
    const write = providers.notion.writes.at(-1)!;
    expect(write.body.parent).toEqual({ page_id: WIKI });
    expect(JSON.stringify(write.body.children)).toMatch(/Über Data Town erstellt für Ben Mitarbeiter[^"]* · MCP KI/);
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect((await objectsOf(sourceId))["Wiki/Protokoll"]).toMatchObject({ classification: "internal", parent_id: objects.Wiki!.id });
    expect(text(await call("notion_read_page", { page: "Wiki/Protokoll" }))).toContain("# Heute");
  });

  it("hängt Text an Seiten und Einträge an, Vorhandenes bleibt", async () => {
    expect((await call("notion_append", { page: "Wiki", content: "Nachtrag eins" })).isError).toBeFalsy();
    const wiki = text(await call("notion_read_page", { page: "Wiki" }));
    expect(wiki).toContain("Willkommen");
    expect(wiki).toContain("Nachtrag eins");
    expect((await call("notion_append", { page: "Wiki/Kunden", entry: ACME, content: "Angerufen" })).isError).toBeFalsy();
    expect(text(await call("notion_read_entry", { database: "Wiki/Kunden", entry: ACME }))).toContain("Angerufen");
  });

  it("legt Einträge mit vorhandenen Werten an", async () => {
    const created = await call("notion_create_entry", { database: "Wiki/Kunden", title: "Beta AG", properties: { Status: "Offen" } });
    expect(created.isError).toBeFalsy();
    expect(providers.notion.writes.at(-1)!.body).toMatchObject({ parent: { database_id: KUNDEN }, properties: { Status: { status: { name: "Offen" } } } });
    expect(text(await call("notion_read_page", { page: "Wiki/Kunden" }))).toContain("Beta AG");
  });

  it("schreibt nichts bei gesperrten Zielen, fremden Einträgen, falschen Werten und zu langem Text", async () => {
    const before = providers.notion.writes.length;
    const rejected: [string, Record<string, unknown>][] = [
      ["notion_create_page", { parent: "Wiki/Gehälter", title: "x" }],
      ["notion_create_page", { parent: "Projekte-2027", title: "x" }],
      ["notion_create_page", { parent: "Wiki/Kunden", title: "x" }],
      ["notion_append", { page: "Wiki/Gehälter", content: "x" }],
      ["notion_append", { page: "Wiki/Kunden", content: "x" }],
      ["notion_append", { page: "Wiki/Kunden", entry: "1111aaaa-0000-0000-0000-000000000003", content: "x" }],
      ["notion_append", { page: "Wiki", entry: ACME, content: "x" }],
      ["notion_append", { page: "Wiki", content: "- x\n".repeat(100) }],
      ["notion_create_entry", { database: "Wiki/Kunden", title: "x", properties: { Status: "Neu" } }],
      ["notion_create_entry", { database: "Wiki", title: "x" }],
    ];
    for (const [name, args] of rejected) expect((await call(name, args)).isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
    expect(providers.notion.writes).toHaveLength(before);
  });

  it("nennt bei fehlendem Recht den Weg und lässt die Quelle 🟢", async () => {
    providers.notion.canInsert = false;
    const failed = await call("notion_append", { page: "Wiki", content: "x" });
    providers.notion.canInsert = true;
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain("Inhalte einfügen");
    expect(text(failed)).toContain("Neu verbinden");
    const [source] = await sql<{ health_status: string }[]>`select health_status from sources where id = ${sourceId}`;
    expect(source!.health_status).toBe("green");
  });

  it("nimmt das Schreiben auf einer Unterseite einzeln weg und protokolliert nur Kennungen", async () => {
    await grant(people.ben!.id, objects["Wiki/Onboarding"]!.id, "read");
    expect((await call("notion_append", { page: "Wiki/Onboarding", content: "x" })).isError).toBe(true);
    const log = JSON.stringify(await listAudit(sql, { limit: 200 }));
    expect(log).toContain(`page:${WIKI}`);
    expect(log).toContain(`entry:${ACME}`);
    for (const secret of ["Nachtrag eins", "Angerufen", "Beta AG"]) expect(log).not.toContain(secret);
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });
});

describe("M10: Miro", () => {
  it("übernimmt Boards, liest freigegebene mit Rahmen und lässt gesperrte weg", async () => {
    const { authorize, callback } = await connect("miro", "miro-code");
    expect(authorize.origin + authorize.pathname).toBe("https://miro.com/oauth/authorize");
    const sourceId = sourceIdFrom(callback.location);
    const objects = await objectsOf(sourceId);
    expect(Object.keys(objects).sort()).toEqual(["Personalplanung", "Roadmap"]);
    const [source] = await sql<{ config: { account: string } }[]>`select config from sources where id = ${sourceId}`;
    expect(source!.config.account).toBe("Design-Team");
    // Miro geht höchstens bis ✏️.
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" })).status).toBe(400);

    await classify([objects.Roadmap!.id], "internal");
    await classify([objects.Personalplanung!.id], "blocked");
    await grant(people.ben!.id, objects.Roadmap!.id, "read");
    const client = await mcpFor("ben");
    expect(text(await client.callTool({ name: "miro_list_boards", arguments: {} }))).not.toContain("Personalplanung");
    const board = text(await client.callTool({ name: "miro_read_board", arguments: { board: "Roadmap" } }));
    // Nach Rahmen gruppiert, mit Position und Größe, in Lesereihenfolge.
    expect(board).toMatch(/Außerhalb von Rahmen.*Ziele & Ideen.*## Rahmen „Q1“ \(x 0, y 0, 800×600, Kennung f1\).*\[Notiz · x 100, y 100, 200×200\] Zuerst.*\[Notiz · x 400, y 110, 200×200\] Notion anbinden/);
    expect(board).toContain("[Bild · x 900, y 50] (ohne Titel)");
    expect(board).toContain("Ziele & Ideen");
    expect((await client.callTool({ name: "miro_read_board", arguments: { board: "Personalplanung" } })).isError).toBe(true);
  });
});

describe("✏️ bei Miro", () => {
  let sourceId = "";
  let client: Client;
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const roadmap = () => providers.miro.boards.find((board) => board.id === "board-1")!;

  it("meldet einen fehlenden Scope als 🟡 und bietet das Schreiben dann nicht an", async () => {
    const [source] = await sql<{ id: string }[]>`select id from sources where kind = 'miro'`;
    sourceId = source!.id;
    const objects = await objectsOf(sourceId);
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "draft" })).status).toBe(200);
    expect((await grant(people.ben!.id, objects.Roadmap!.id, "draft")).status).toBe(200);
    client = await mcpFor("ben", "read_draft");
    const names = async () => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("miro_create"));
    const health = async () => (await sql<{ health_status: string }[]>`select health_status from sources where id = ${sourceId}`)[0]!.health_status;
    expect(await health()).toBe("yellow");
    expect(await names()).toEqual([]);
    providers.miro.scopes = ["boards:read", "boards:write"];
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(await health()).toBe("green");
    expect(await names()).toHaveLength(3);
    // Fällt der Scope zwischen zwei Prüfungen weg, nennt die Meldung den Weg.
    providers.miro.scopes = ["boards:read"];
    expect(text(await call("miro_create_text", { board: "Roadmap", text: "x" }))).toContain("boards:write");
    providers.miro.scopes = ["boards:read", "boards:write"];
  });

  it("legt Rahmen, Notizen und Text an, ohne etwas zu verdecken, mit Hinweis und ohne HTML der KI", async () => {
    const before = structuredClone(roadmap().items);
    expect((await call("miro_create_frame", { board: "Roadmap", title: "Ideen" })).isError).toBeFalsy();
    const frame = roadmap().items.at(-1)!;
    expect(frame.data.title).toContain("Ideen (Über Data Town erstellt für Ben Mitarbeiter");

    const notes = Array.from({ length: 20 }, (_, index) => `Idee ${index} <b>&`);
    expect((await call("miro_create_notes", { board: "Roadmap", notes, frame: frame.id })).isError).toBeFalsy();
    const added = roadmap().items.filter((item) => item.parent?.id === frame.id);
    expect(added).toHaveLength(20);
    expect(added[0]!.data.content).toMatch(/^<p>Idee 0 &lt;b&gt;&amp;<\/p><p>Über Data Town erstellt für Ben/);
    expect(new Set(added.map((item) => `${item.position!.x}/${item.position!.y}`)).size).toBe(20);

    expect((await call("miro_create_text", { board: "Roadmap", text: "Zeile 1\nZeile 2" })).isError).toBeFalsy();
    expect(roadmap().items.at(-1)!.position!.x).toBeGreaterThan(frame.position!.x + frame.geometry!.width! / 2);
    expect(text(await call("miro_read_board", { board: "Roadmap" }))).toContain("Idee 0 <b>&");
    expect(roadmap().items.slice(0, before.length)).toEqual(before);
  });

  it("schreibt nichts bei vollem oder unbekanntem Rahmen, zu vielen Notizen und gesperrten Boards", async () => {
    const before = providers.miro.writes.length;
    const frame = roadmap().items.find((item) => item.data.title?.startsWith("Ideen"))!;
    for (const args of [
      { board: "Roadmap", notes: ["x"], frame: frame.id },
      { board: "Roadmap", notes: ["x"], frame: "Gibt es nicht" },
      { board: "Roadmap", notes: Array.from({ length: 21 }, () => "x") },
      { board: "Personalplanung", notes: ["x"] },
    ]) {
      expect((await call("miro_create_notes", args)).isError).toBe(true);
    }
    expect(providers.miro.writes).toHaveLength(before);
    const log = JSON.stringify(await listAudit(sql, { limit: 200 }));
    expect(log).toContain("item:neu-");
    expect(log).not.toContain("Idee 0");
  });
});

describe("Miro-Bereiche als Ordner", () => {
  let sourceId = "";
  const sync = () => api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
  const board = (id: string) => providers.miro.boards.find((entry) => entry.id === id)!;

  it("legt Bereiche über die Boards; eigene Stufen bleiben, nie eingestufte Boards erben", async () => {
    const [source] = await sql<{ id: string }[]>`select id from sources where kind = 'miro'`;
    sourceId = source!.id;
    providers.miro.boards.push({ id: "board-3", name: "Ideen", items: [] }, { id: "board-4", name: "Lose", items: [] });
    await sync();
    expect((await objectsOf(sourceId)).Ideen).toMatchObject({ classification: "unclassified", parent_id: null });

    for (const id of ["board-1", "board-2", "board-3"]) board(id).project = "30744573451234711";
    await sync();
    let objects = await objectsOf(sourceId);
    // Vorläufiger Name aus der Kennung: Er verrät keine Titel gesperrter Boards.
    const space = objects["Bereich 4711"]!;
    expect(space).toMatchObject({ kind: "space", classification: "unclassified", parent_id: null });
    expect(objects["Bereich 4711/Roadmap"]).toMatchObject({ classification: "internal", parent_id: space.id });
    expect(objects["Bereich 4711/Personalplanung"]).toMatchObject({ classification: "blocked", parent_id: space.id });
    expect(objects["Bereich 4711/Ideen"]).toMatchObject({ classification: "unclassified", parent_id: space.id });
    expect(objects.Lose).toMatchObject({ parent_id: null });

    await classify([space.id], "personal");
    objects = await objectsOf(sourceId);
    expect(objects["Bereich 4711/Ideen"]!.classification).toBe("personal");
    expect(objects["Bereich 4711/Roadmap"]!.classification).toBe("internal");
    expect(objects["Bereich 4711/Personalplanung"]!.classification).toBe("blocked");
  });

  it("benennt Bereiche dauerhaft um, aber keine Boards und keinen Namen doppelt", async () => {
    let objects = await objectsOf(sourceId);
    const space = objects["Bereich 4711"]!;
    const rename = (id: string, name: string, who = "anna") => api(who, "PATCH", `/api/admin/objects/${id}`, { name });
    expect((await rename(space.id, "Marketing", "ben")).status).toBe(403);
    expect((await rename(objects.Lose!.id, "Neu")).status).toBe(400);
    expect((await rename(space.id, "lose")).status).toBe(409);
    expect((await rename(space.id, "  ")).status).toBe(400);
    expect((await rename(space.id, "Marketing/Vertrieb")).json).toEqual({ name: "Marketing-Vertrieb" });
    expect((await rename(space.id, "Marketing")).status).toBe(200);
    const expected = ["Lose", "Marketing", "Marketing/Ideen", "Marketing/Personalplanung", "Marketing/Roadmap"];
    expect(Object.keys(await objectsOf(sourceId)).sort()).toEqual(expected);

    // Der Name übersteht Synchronisierung und Neu-Verbinden.
    const started = await api("anna", "POST", `/api/admin/sources/${sourceId}/reconnect`);
    const state = new URL(started.json.url as string).searchParams.get("state")!;
    await api("anna", "GET", `/api/sources/oauth/callback?code=miro-code&state=${encodeURIComponent(state)}`);
    objects = await objectsOf(sourceId);
    expect(Object.keys(objects).sort()).toEqual(expected);
    expect(objects.Marketing!.id).toBe(space.id);
    expect(JSON.stringify(await listAudit(sql, { limit: 20 }))).toContain("object.renamed");
  });

  it("vererbt Rechte vom Bereich; die KI sieht Boards mit Bereich im Namen, den Bereich selbst nicht als Board", async () => {
    const objects = await objectsOf(sourceId);
    expect((await grant(people.ben!.id, objects.Marketing!.id, "read")).status).toBe(200);
    const client = await mcpFor("ben");
    const list = await client.callTool({ name: "miro_list_boards", arguments: {} });
    expect(list.content).toHaveLength(2);
    expect(text(list)).toContain("Marketing/Ideen");
    expect(text(list)).toContain("Marketing/Roadmap");
    expect(text(list)).not.toContain("Personalplanung");
    expect((await client.callTool({ name: "miro_read_board", arguments: { board: "Marketing/Roadmap" } })).isError).toBeFalsy();
    expect(text(await client.callTool({ name: "miro_read_board", arguments: { board: "Marketing" } }))).toContain("kein Board");
  });

  it("behält beim Herausnehmen aus dem Bereich die Stufe, aber nicht das geerbte Recht", async () => {
    delete board("board-3").project;
    await sync();
    expect((await objectsOf(sourceId)).Ideen).toMatchObject({ classification: "personal", parent_id: null });
    const client = await mcpFor("ben");
    expect(text(await client.callTool({ name: "miro_list_boards", arguments: {} }))).not.toContain("Ideen");
  });
});

describe("M10: Microsoft Teams", () => {
  it("meldet sich mit PKCE im Tenant an, übernimmt Teams und Kanäle und liest nur freigegebene Kanäle", async () => {
    const { authorize, callback } = await connect("teams", "ms-code", { tenant: "firma.onmicrosoft.com" });
    expect(authorize.pathname).toBe("/firma.onmicrosoft.com/oauth2/v2.0/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("scope")).toContain("ChannelMessage.Read.All");
    expect(providers.microsoft.tenants).toContain("firma.onmicrosoft.com");
    const sourceId = sourceIdFrom(callback.location);
    const objects = await objectsOf(sourceId);
    expect(Object.keys(objects).sort()).toEqual(["Vertrieb", "Vertrieb/Allgemein", "Vertrieb/Betriebsrat"]);
    expect(objects["Vertrieb/Allgemein"]).toMatchObject({ kind: "channel", parent_id: objects.Vertrieb!.id });

    await classify([objects.Vertrieb!.id], "internal");
    await classify([objects["Vertrieb/Betriebsrat"]!.id], "blocked");
    await grant(people.ben!.id, objects.Vertrieb!.id, "read");
    const client = await mcpFor("ben");
    const channels = text(await client.callTool({ name: "teams_list_channels", arguments: {} }));
    expect(channels).toContain("Vertrieb/Allgemein");
    expect(channels).not.toContain("Betriebsrat");
    const messages = text(await client.callTool({ name: "teams_read_messages", arguments: { channel: "Vertrieb/Allgemein" } }));
    expect(messages).toContain("Angebot für ACME ist raus.");
    expect(messages).toContain("Von: Mia");
    expect((await client.callTool({ name: "teams_read_messages", arguments: { channel: "Vertrieb/Betriebsrat" } })).isError).toBe(true);
    expect(text(await client.callTool({ name: "teams_read_messages", arguments: { channel: "Vertrieb" } }))).toContain("kein Kanal");

    providers.microsoft.consent = false;
    expect(text(await client.callTool({ name: "teams_read_messages", arguments: { channel: "Vertrieb/Allgemein" } }))).toContain("ChannelMessage.Read.All");
    providers.microsoft.consent = true;
  });

  it("⚡: sendet erst nach Freischalten und Neu-Verbinden, mit Fußzeile und ohne Erwähnungen", async () => {
    const [source] = await sql<{ id: string }[]>`select id from sources where kind = 'teams'`;
    const sourceId = source!.id;
    const objects = await objectsOf(sourceId);
    // Lesende Quelle: kein Senderecht verlangt. Auch Anmeldungen ohne gespeicherte Scopes erneuern sich weiter.
    expect(providers.microsoft.granted).not.toContain("ChannelMessage.Send");
    const { scopes, ...old } = await credentialsOf(sourceId);
    expect(scopes).toContain("ChannelMessage.Read.All");
    await sql`update sources set credentials_enc = ${deps.vault.encrypt(JSON.stringify(old))} where id = ${sourceId}`;

    // Bei der Quelle gibt ein zweiter Admin ⚡ frei.
    await person("paula", "admin", "Paula Admin");
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" })).json).toMatchObject({ pending: true });
    expect((await api("paula", "POST", `/api/admin/sources/${sourceId}/access/approve`)).status).toBe(200);
    expect((await grant(people.ben!.id, objects.Vertrieb!.id, "execute")).status).toBe(200);

    const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "KI sendet", template: "read_draft_execute" });
    const mcpId = (created.json.mcp as { id: string }).id;
    expect((await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`)).status).toBe(200);
    const { client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    });
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const sendTools = async () => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => /send|reply/.test(name)).sort();

    // Noch mit der alten Anmeldung: Die Erneuerung klappt, das Senden nicht.
    await expireToken(sourceId);
    const early = await call("teams_send_message", { channel: "Vertrieb/Allgemein", text: "x" });
    expect(text(early)).toContain("ChannelMessage.Send");
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    const [state] = await sql<{ health_status: string }[]>`select health_status from sources where id = ${sourceId}`;
    expect(state!.health_status).toBe("yellow");
    expect(await sendTools()).toEqual([]);

    const started = await api("anna", "POST", `/api/admin/sources/${sourceId}/reconnect`);
    const authorize = new URL(started.json.url as string);
    consentAt(authorize);
    expect(providers.microsoft.granted).toContain("ChannelMessage.Send");
    await api("anna", "GET", `/api/sources/oauth/callback?code=ms-code&state=${encodeURIComponent(authorize.searchParams.get("state")!)}`);
    expect(await sendTools()).toEqual(["teams_reply", "teams_send_message"]);
    await expireToken(sourceId);

    const sent = await call("teams_send_message", { channel: "Vertrieb/Allgemein", text: 'Hallo <at id="0">Mia</at>\nsiehe https://a.test/x?a=1&b=2.' });
    expect(sent.isError).toBeFalsy();
    const html = providers.microsoft.sent.at(-1)!.html;
    expect(html).toContain("Hallo &lt;at id=&quot;0&quot;&gt;Mia&lt;/at&gt;<br>siehe ");
    expect(html).toContain('<a href="https://a.test/x?a=1&amp;b=2">https://a.test/x?a=1&amp;b=2</a>.');
    expect(html).toContain("Über Data Town erstellt für Ben Mitarbeiter");
    expect((await credentialsOf(sourceId)).scopes).toContain("ChannelMessage.Send");

    expect((await call("teams_reply", { channel: "Vertrieb/Allgemein", message: "message:m1", text: "Danke" })).isError).toBeFalsy();
    expect(providers.microsoft.sent.at(-1)!.path).toContain("/messages/m1/replies");
    const count = providers.microsoft.sent.length;
    expect((await call("teams_reply", { channel: "Vertrieb/Allgemein", message: "m2", text: "x" })).isError).toBe(true);
    expect((await call("teams_send_message", { channel: "Vertrieb/Betriebsrat", text: "x" })).isError).toBe(true);
    expect((await call("teams_send_message", { channel: "Vertrieb", text: "x" })).isError).toBe(true);
    expect(providers.microsoft.sent).toHaveLength(count);
    const log = JSON.stringify(await listAudit(sql, { limit: 300 }));
    expect(log).toContain("message:gesendet-1");
    expect(log).not.toContain("Danke");
  });

  it("hält die Log-Kette unversehrt", async () => {
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });
});
