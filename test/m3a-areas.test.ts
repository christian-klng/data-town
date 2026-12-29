import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { fetchVia, startFakeGitHub, TEST_APP_ID, TEST_PRIVATE_KEY, type FakeGitHub } from "./fake-github.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M3a „Rechte pro Bereich“, Ende-zu-Ende über echtes HTTP und einen MCP-Client aus dem offiziellen SDK:
 * Der Admin grenzt pro Bereich die Stufe und einzelne Aktionen ein, die Person bekommt nie mehr, ein MCP grenzt
 * pro Bereich und mit Aktionen pro Quelle weiter ein. Die Einstufung sperrt unabhängig davon.
 */

const sql = testDb();
let fake: FakeGitHub;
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
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

const text = (result: Record<string, unknown>) => JSON.stringify(result.content);
const toolNames = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();

interface Cell {
  allowed: boolean;
  blockedByLabel: string | null;
  reason: string | null;
}
type EffectiveObject = { object: string; read: Cell; draft: Cell; execute: Cell };

beforeAll(async () => {
  fake = await startFakeGitHub();
  fake.state.permissions = { metadata: "read", contents: "write", issues: "write", pull_requests: "write" };
  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = { ...testDeps(sql), fetch: fetchVia(fake) };
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("paula", "pruefer", "Paula Prüferin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
});

afterAll(async () => {
  await app.close();
  await fake.close();
  await sql.end();
});

describe("M3a: Rechte pro Bereich", () => {
  let sourceId = "";
  const objects: Record<string, string> = {};
  let mcpId = "";
  let client: Client;

  const connect = async (id: string) =>
    (
      await connectMcp(new URL(`${base}/mcp/${id}`), async (requestId) => {
        const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
        return decision.json.redirectTo as string;
      })
    ).client;
  const area = (name: string, body: Record<string, unknown>) => api("anna", "PUT", `/api/admin/areas/${objects[name]}`, body);
  const grant = (name: string, level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects[name], level });
  const effective = async (id: string) => (await api("anna", "GET", `/api/mcps/${id}/effective`)).json as { objects: EffectiveObject[]; tools: { name: string }[] };

  it("legt eine Quelle mit „Lesen + Entwürfe“ an; Bereiche übernehmen die Einstellung der Quelle", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/github", { name: "GitHub acme", appId: TEST_APP_ID, privateKey: TEST_PRIVATE_KEY, accessLevel: "draft" });
    expect(created.status).toBe(200);
    sourceId = (created.json.source as { id: string }).id;
    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    for (const object of detail.json.objects as { id: string; name: string }[]) objects[object.name] = object.id;
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["acme/website"], objects["acme/neu"]], classification: "internal" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["acme/gehaelter"]], classification: "blocked" });

    const city = await api("anna", "GET", "/api/city");
    const source = (city.json.sources as { id: string; objects: { name: string; area: { level: string; own: boolean; inheritedFrom: string } }[] }[]).find((entry) => entry.id === sourceId)!;
    expect(source.objects.find((object) => object.name === "acme/website")!.area).toMatchObject({ level: "draft", own: false, inheritedFrom: "source" });
  });

  it("begrenzt die Person auf die Grenze des Bereichs; mehr als die Quelle geht im Bereich nicht", async () => {
    expect((await area("acme/website", { level: "execute" })).status).toBe(400);
    expect((await area("acme/website", { level: "read" })).status).toBe(200);
    const capped = await grant("acme/website", "draft");
    expect(capped.status).toBe(400);
    expect(capped.json.message).toContain("Bereich nur lesend");
    expect((await area("acme/website", { level: "inherit" })).status).toBe(200);
    expect((await grant("acme/website", "draft")).status).toBe(200);
    expect((await grant("acme/neu", "read")).status).toBe(200);
    // Die Einstufung sperrt weiter, auch wenn der Bereich alles erlaubt.
    expect((await grant("acme/gehaelter", "read")).status).toBe(400);

    const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben", template: "read_draft" });
    mcpId = (created.json.mcp as { id: string }).id;
    client = await connect(mcpId);
    expect(await toolNames(client)).toContain("github_create_issue");
  });

  it("nimmt dem MCP ✏️ sofort, wenn der Admin den Bereich auf „nur lesen“ stellt", async () => {
    expect((await area("acme/website", { level: "read" })).status).toBe(200);
    expect(await toolNames(client)).not.toContain("github_create_issue");
    const website = (await effective(mcpId)).objects.find((entry) => entry.object === "acme/website")!;
    expect(website.read.allowed).toBe(true);
    expect(website.draft).toMatchObject({ allowed: false, blockedByLabel: "Bereich", reason: "Bereich nur lesend" });
    // Das Recht der Person bleibt gespeichert und wirkt wieder, sobald der Bereich es erlaubt.
    expect((await area("acme/website", { level: "inherit" })).status).toBe(200);
    expect(await toolNames(client)).toContain("github_create_issue");
  });

  it("sperrt einen Bereich ganz: Er erscheint für die KI nicht mehr", async () => {
    expect((await area("acme/neu", { level: "none" })).status).toBe(200);
    const repos = text(await client.callTool({ name: "github_list_repos", arguments: {} }));
    expect(repos).toContain("acme/website");
    expect(repos).not.toContain("acme/neu");
    const denied = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/neu" } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain("Nicht gefunden");
    expect((await area("acme/neu", { level: "inherit" })).status).toBe(200);
  });

  it("schaltet einzelne Aktionen pro Bereich ab", async () => {
    expect((await area("acme/website", { level: "draft", disabledActions: ["issues.create", "issues.read"] })).status).toBe(200);
    expect((await area("acme/website", { level: "draft", disabledActions: ["gibt.es.nicht"] })).status).toBe(400);
    const names = await toolNames(client);
    expect(names).not.toContain("github_create_issue");
    expect(names).toContain("github_comment");
    // Lesen von Issues geht noch in acme/neu, deshalb bleibt das Werkzeug, aber nicht für acme/website.
    expect(names).toContain("github_list_issues");
    const blocked = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain("„Issues/PRs lesen“ ist im Bereich abgeschaltet");
    const allowed = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/neu" } });
    // Die Pipeline lässt den Aufruf durch (die nachgebaute GitHub-API kennt für acme/neu keine Issues).
    expect(text(allowed)).not.toContain("abgeschaltet");
    const [last] = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where category = 'mcp' order by id desc limit 1`;
    expect(last?.details.outcome).not.toBe("blocked");
    const [entry] = await sql<{ details: Record<string, unknown> }[]>`
      select details from audit_log where category = 'mcp' order by id desc offset 1 limit 1`;
    expect(entry?.details).toMatchObject({ outcome: "blocked", reason: "action_not_allowed", blockedBy: "bereich" });
    expect((await area("acme/website", { level: "inherit" })).status).toBe(200);
  });

  it("grenzt einen MCP auf einzelne Bereiche ein; Erweitern des eigenen MCP braucht eine zweite Person", async () => {
    const created = await api("anna", "POST", "/api/admin/mcps", {
      userId: people.ben!.id,
      name: "Nur Website",
      template: "read_draft",
      objectLevels: { [objects["acme/neu"]!]: "none", [objects["acme/website"]!]: "read" },
    });
    expect(created.status).toBe(200);
    const narrowId = (created.json.mcp as { id: string }).id;
    const rights = await effective(narrowId);
    expect(rights.objects.find((entry) => entry.object === "acme/neu")!.read).toMatchObject({ allowed: false, blockedByLabel: "MCP-Bereiche" });
    expect(rights.objects.find((entry) => entry.object === "acme/website")!.draft).toMatchObject({ allowed: false, blockedByLabel: "MCP-Bereiche" });
    expect(rights.tools.map((tool) => tool.name)).not.toContain("github_create_issue");
    const narrow = await connect(narrowId);
    const repos = text(await narrow.callTool({ name: "github_list_repos", arguments: {} }));
    expect(repos).toContain("acme/website");
    expect(repos).not.toContain("acme/neu");

    // Unbekannte Bereiche werden abgelehnt.
    const unknown = await api("anna", "PATCH", `/api/admin/mcps/${narrowId}`, { objectLevels: { "00000000-0000-4000-8000-000000000000": "read" } });
    expect(unknown.status).toBe(400);
    // Für jemand anderen erweitert ein Admin sofort.
    const widened = await api("anna", "PATCH", `/api/admin/mcps/${narrowId}`, { objectLevels: {} });
    expect(widened.json.mcp).toMatchObject({ objectLevels: {}, pendingChange: null });

    // Den eigenen MCP erweitern: wartet auf eine zweite Person.
    const own = await api("anna", "POST", "/api/admin/mcps", { userId: people.anna!.id, name: "Annas Claude", template: "read_only", objectLevels: { [objects["acme/neu"]!]: "none" } });
    const ownId = (own.json.mcp as { id: string }).id;
    await api("paula", "POST", `/api/admin/mcps/${ownId}/approve`);
    const narrowed = await api("anna", "PATCH", `/api/admin/mcps/${ownId}`, { objectLevels: { [objects["acme/neu"]!]: "none", [objects["acme/website"]!]: "none" } });
    expect(narrowed.json.mcp).toMatchObject({ pendingChange: null });
    const expanded = await api("anna", "PATCH", `/api/admin/mcps/${ownId}`, { objectLevels: {} });
    expect(expanded.json.mcp).toMatchObject({ pendingChange: { objectLevels: {} } });
    expect((expanded.json.mcp as { objectLevels: Record<string, string> }).objectLevels).toMatchObject({ [objects["acme/website"]!]: "none" });
  });

  it("vergibt Aktionen bei „Benutzerdefiniert“ pro Quelle", async () => {
    const old = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Alt", template: "custom", customActions: ["github:repos.list"] });
    expect(old.status).toBe(400);
    const created = await api("anna", "POST", "/api/admin/mcps", {
      userId: people.ben!.id,
      name: "Nur auflisten",
      template: "custom",
      customActions: [`${sourceId}:repos.list`],
    });
    expect(created.status).toBe(200);
    const id = (created.json.mcp as { id: string }).id;
    expect((await effective(id)).tools.map((tool) => tool.name)).toEqual(["github_list_repos"]);
    const city = await api("anna", "GET", "/api/city");
    expect((city.json.catalog as { sourceId: string; actions: { key: string }[] }[]).find((entry) => entry.sourceId === sourceId)!.actions[0]!.key).toBe(
      `${sourceId}:repos.list`,
    );
  });

  it("Einstufung schlägt Rechte: Ein gesperrter Bereich lässt sich nicht erlauben, nur einschränken", async () => {
    const refused = await area("acme/gehaelter", { level: "read" });
    expect(refused.status).toBe(400);
    expect(refused.json.message).toContain("gesperrt");
    expect((await area("acme/gehaelter", { level: "none" })).status).toBe(200);
    expect((await area("acme/gehaelter", { level: "inherit" })).status).toBe(200);
  });

  it("protokolliert jede Änderung, die Kette bleibt gültig", async () => {
    const rows = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where action = 'area.limit_changed' order by id`;
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(rows[0]!.details).toMatchObject({ object: "acme/website", from: null, to: "read" });
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });
});
