import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { STOP_MESSAGE } from "../src/safety/emergency.js";
import { localTime } from "../src/safety/rules.js";
import { buildServer } from "../src/web/server.js";
import { fetchVia, startFakeGitHub, TEST_APP_ID, TEST_PRIVATE_KEY, type FakeGitHub } from "./fake-github.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M3 „Rechtemodell vollständig“, Ende-zu-Ende über echtes HTTP und einen MCP-Client aus dem offiziellen SDK:
 * Ein MCP mit ✏️ legt Issues an, kann aber nicht mergen, solange ⚡ nicht freigegeben ist. ⚡ braucht eine zweite
 * Person auf Quelle und MCP. Der Not-Aus greift bei der nächsten Anfrage. Sperrregeln kürzen, begrenzen und sperren.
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

beforeAll(async () => {
  fake = await startFakeGitHub();
  // Die App hat bei GitHub Schreibrechte (Einstellung der Quelle: Lesen + Entwürfe).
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
  await person("mia", "mitarbeiter", "Mia Mitarbeiterin");
});

afterAll(async () => {
  await app.close();
  await fake.close();
  await sql.end();
});

describe("M3: ✏️ und ⚡ bei GitHub, Vorlagen, Not-Aus, Sperrregeln", () => {
  let sourceId = "";
  const objects: Record<string, string> = {};
  let mcpId = "";
  let client: Client;

  const reconnect = async () => {
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
  };

  it("legt eine Quelle mit „Lesen + Entwürfe“ an; die Prüfung erwartet genau diese Rechte", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/github", {
      name: "GitHub acme",
      appId: TEST_APP_ID,
      privateKey: TEST_PRIVATE_KEY,
      accessLevel: "draft",
    });
    expect(created.status).toBe(200);
    const source = created.json.source as { id: string; healthStatus: string; accessLevel: string };
    sourceId = source.id;
    expect(source).toMatchObject({ healthStatus: "green", accessLevel: "draft" });

    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    for (const object of detail.json.objects as { id: string; name: string }[]) objects[object.name] = object.id;
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["acme/website"]], classification: "internal" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["acme/gehaelter"]], classification: "blocked" });
  });

  it("vergibt pro Person höchstens die Stufe, die die Quelle erlaubt", async () => {
    const grant = (level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects["acme/website"], level });
    const execute = await grant("execute");
    expect(execute.status).toBe(400);
    expect(execute.json.message).toContain("Ausführen ist für dieses Objekt nicht möglich");
    const draft = await grant("draft");
    expect(draft.json).toMatchObject({ changed: true, grants: [{ read: true, write: true, execute: false }] });
    // 🔴 bleibt gesperrt, auch für ✏️.
    expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects["acme/gehaelter"], level: "draft" })).status).toBe(400);
  });

  it("bietet einem MCP „Lesen + Entwürfe“ die ✏️-Werkzeuge an, aber kein Mergen", async () => {
    const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben", template: "read_draft" });
    expect(created.json.mcp).toMatchObject({ status: "active", templateLabel: "Lesen + Entwürfe" });
    mcpId = (created.json.mcp as { id: string }).id;
    await reconnect();

    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["github_create_issue", "github_comment", "github_create_pull_request", "github_push_files", "github_update_issue"]),
    );
    for (const name of ["github_merge_pull_request", "github_push_default_branch", "github_delete_branch", "github_delete_comment"]) {
      expect(names).not.toContain(name);
    }
    const createIssue = tools.find((tool) => tool.name === "github_create_issue")!;
    expect(createIssue.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("legt ein Issue an: Token nur für dieses Repo, Fußzeile mit Person und MCP, im Log ohne Inhalt", async () => {
    const result = await client.callTool({
      name: "github_create_issue",
      arguments: { repo: "acme/website", title: "Tippfehler auf der Startseite", body: "Dort steht Wilkommen." },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Issue #10 angelegt");

    const write = fake.writes.find((entry) => entry.method === "POST" && entry.path === "/repos/acme/website/issues")!;
    expect(write.body.body).toContain("Über Data Town erstellt für Ben Mitarbeiter · MCP Claude von Ben");
    expect(write.token.repositoryIds).toEqual([11]);
    expect(write.token.permissions).toMatchObject({ issues: "write" });
    expect(write.token.permissions.contents).toBeUndefined();

    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(entry?.details).toMatchObject({
      outcome: "allowed",
      level: "draft",
      action: "issues.create",
      object: "acme/website",
      refs: ["issue#10"],
      params: {},
    });
    expect(JSON.stringify(entry)).not.toContain("Wilkommen");
  });

  it("legt einen Entwurfs-PR nur bei geschütztem Standard-Branch an", async () => {
    const files = [{ path: "docs/hallo.md", content: "# Hallo" }];
    const created = await client.callTool({ name: "github_create_pull_request", arguments: { repo: "acme/website", title: "Neue Hilfe", files } });
    expect(text(created)).toContain("Entwurfs-PR");
    const ref = fake.writes.find((entry) => entry.path === "/repos/acme/website/git/refs")!;
    expect(ref.body.ref).toBe("refs/heads/data-town/neue-hilfe");
    expect(fake.writes.find((entry) => entry.path === "/repos/acme/website/pulls")!.body.draft).toBe(true);

    fake.state.protectedBranches.delete("website");
    const unprotected = await client.callTool({ name: "github_create_pull_request", arguments: { repo: "acme/website", title: "Noch eine", files } });
    expect(unprotected.isError).toBe(true);
    expect(text(unprotected)).toContain("Standard-Branch nicht geschützt");
    fake.state.protectedBranches.add("website");
  });

  it("kann nicht mergen, solange ⚡ nicht freigegeben ist, und schreibt nie in 🔴", async () => {
    // Nicht angeboten heißt unbekannt: Das SDK v2 antwortet laut Spezifikation mit einem Protokollfehler (-32602).
    await expect(
      client.callTool({ name: "github_merge_pull_request", arguments: { repo: "acme/website", number: 2 } }),
    ).rejects.toThrow(/github_merge_pull_request/);
    expect(fake.writes.some((entry) => entry.path.endsWith("/merge"))).toBe(false);

    const secret = await client.callTool({ name: "github_create_issue", arguments: { repo: "acme/gehaelter", title: "x" } });
    expect(text(secret)).toContain("Nicht gefunden: acme/gehaelter");
    expect(fake.requests.some((request) => request.includes("gehaelter"))).toBe(false);
  });

  it("zeigt die effektiven Rechte mit der Ebene, die sperrt", async () => {
    const view = await api("ben", "GET", `/api/mcps/${mcpId}/effective`);
    expect(view.status).toBe(200);
    const website = (view.json.objects as { object: string; read: { allowed: boolean }; draft: { allowed: boolean }; execute: { allowed: boolean; blockedBy: string; blockedByLabel: string } }[])
      .find((entry) => entry.object === "acme/website")!;
    expect(website.read.allowed).toBe(true);
    expect(website.draft.allowed).toBe(true);
    expect(website.execute).toMatchObject({ allowed: false, blockedBy: "quelle" });
    const tools = (view.json.tools as { name: string }[]).map((tool) => tool.name);
    // Dieselbe Rechnung wie am MCP-Endpunkt: genau die Werkzeuge, die die KI sieht.
    expect([...tools].sort()).toEqual(await toolNames(client));
    expect(tools).not.toContain("github_merge_pull_request");
    // Andere Mitarbeiter sehen fremde MCPs nicht.
    expect((await api("mia", "GET", `/api/mcps/${mcpId}/effective`)).status).toBe(404);
  });

  it("schaltet ⚡ nur mit einer zweiten Person frei: erst die Quelle, dann der MCP", async () => {
    const requested = await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" });
    expect(requested.json).toMatchObject({ pending: true, source: { accessLevel: "draft", pendingAccessLevel: "execute" } });
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/access/approve`)).status).toBe(403);
    const approved = await api("paula", "POST", `/api/admin/sources/${sourceId}/access/approve`);
    expect(approved.json.source).toMatchObject({ accessLevel: "execute", pendingAccessLevel: null });

    expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects["acme/website"], level: "execute" })).status).toBe(200);
    // Quelle und Person erlauben ⚡ jetzt, die Vorlage des MCP noch nicht.
    let view = await api("anna", "GET", `/api/mcps/${mcpId}/effective`);
    expect((view.json.objects as { execute: { blockedBy: string } }[])[0]!.execute.blockedBy).toBe("vorlage");
    expect(await toolNames(client)).not.toContain("github_merge_pull_request");

    const patched = await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { template: "read_draft_execute" });
    expect(patched.json.mcp).toMatchObject({ template: "read_draft", pendingTemplateLabel: "Lesen + Entwürfe + Ausführen" });
    expect(await toolNames(client)).not.toContain("github_merge_pull_request");
    expect((await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`)).json.mcp).toMatchObject({ template: "read_draft_execute", pendingChange: null });

    view = await api("anna", "GET", `/api/mcps/${mcpId}/effective`);
    expect((view.json.objects as { execute: { allowed: boolean } }[])[0]!.execute.allowed).toBe(true);
    const { tools } = await client.listTools();
    const merge = tools.find((tool) => tool.name === "github_merge_pull_request")!;
    expect(merge.annotations).toMatchObject({ destructiveHint: true });

    const merged = await client.callTool({ name: "github_merge_pull_request", arguments: { repo: "acme/website", number: 2 } });
    expect(text(merged)).toContain("Pull Request #2 gemergt");
    const write = fake.writes.find((entry) => entry.path === "/repos/acme/website/pulls/2/merge")!;
    expect(write.token.repositoryIds).toEqual([11]);

    const actions = (await listAudit(sql, { category: "admin" })).map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["source.access_requested", "source.access_approved", "mcp.scope_requested", "mcp.scope_approved"]));
  });

  it("stoppt eine Person per Not-Aus sofort und gibt sie mit Begründung wieder frei", async () => {
    expect((await api("ben", "POST", "/api/admin/emergency", { scope: "user", userId: people.ben!.id })).status).toBe(403);
    const started = await api("anna", "POST", "/api/admin/emergency", { scope: "user", userId: people.ben!.id });
    expect(started.status).toBe(200);
    const stopId = (started.json.stop as { id: string }).id;
    expect((await api("anna", "POST", "/api/admin/emergency", { scope: "user", userId: people.ben!.id })).status).toBe(409);

    // Dieselbe, schon verbundene Sitzung: Die Werkzeuge bleiben sichtbar, jeder Aufruf wird abgelehnt.
    const blocked = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain(STOP_MESSAGE);
    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(entry?.details).toMatchObject({ outcome: "blocked", reason: "emergency_stop", stopScope: "user" });

    const city = await api("anna", "GET", "/api/city");
    const ben = (city.json.residents as { id: string; stop: unknown }[]).find((resident) => resident.id === people.ben!.id)!;
    expect(ben.stop).toMatchObject({ startedByLabel: "Anna Admin" });

    expect((await api("anna", "POST", `/api/admin/emergency/${stopId}/end`, { reason: "" })).status).toBe(400);
    const ended = await api("anna", "POST", `/api/admin/emergency/${stopId}/end`, { reason: "Fehlalarm geklärt" });
    expect(ended.json.stop).toMatchObject({ endReason: "Fehlalarm geklärt" });
    expect((await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } })).isError).toBeFalsy();
  });

  it("nimmt bei einem Not-Aus für die Quelle ihre Werkzeuge weg und pausiert die Synchronisation", async () => {
    const started = await api("anna", "POST", "/api/admin/emergency", { scope: "source", sourceId });
    expect(await toolNames(client)).toEqual([]);
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`)).status).toBe(409);
    const view = await api("ben", "GET", `/api/mcps/${mcpId}/effective`);
    expect((view.json.objects as { read: { blockedBy: string } }[])[0]!.read.blockedBy).toBe("not_aus");
    await api("anna", "POST", `/api/admin/emergency/${(started.json.stop as { id: string }).id}/end`, { reason: "Quelle geprüft" });
    expect(await toolNames(client)).toContain("github_list_issues");
  });

  it("trennt beim globalen Not-Aus auf Wunsch alle Verbindungen", async () => {
    const started = await api("anna", "POST", "/api/admin/emergency", { scope: "global", revokeConnections: true, reason: "Verdacht" });
    expect(started.json.stop).toMatchObject({ scope: "global", revokedConnections: 1 });
    await expect(client.listTools()).rejects.toThrow();
    const list = await api("paula", "GET", "/api/admin/emergency");
    expect((list.json.active as unknown[]).length).toBe(1);
    await api("anna", "POST", `/api/admin/emergency/${(started.json.stop as { id: string }).id}/end`, { reason: "Ursache behoben" });
    expect(((await api("paula", "GET", "/api/admin/emergency")).json.active as unknown[]).length).toBe(0);
    await reconnect();
    expect(await toolNames(client)).toContain("github_list_issues");
  });

  it("kürzt auf die erlaubte Menge und sagt es der KI", async () => {
    const rules = (await api("anna", "GET", "/api/admin/rules")).json.rules as Record<string, unknown>;
    expect(rules).toMatchObject({ maxRecords: 100, maxWritesPerHour: 20, workingHoursEnabled: false, timezone: "Europe/Berlin" });
    const { updatedAt: _updatedAt, updatedByLabel: _by, ...input } = rules;
    expect((await api("paula", "PUT", "/api/admin/rules", { ...input, maxRecords: 1 })).status).toBe(403);
    expect((await api("anna", "PUT", "/api/admin/rules", { ...input, timezone: "Mond/Krater" })).status).toBe(400);
    expect((await api("anna", "PUT", "/api/admin/rules", { ...input, maxRecords: 1 })).json.rules).toMatchObject({ maxRecords: 1 });

    const files = await client.callTool({ name: "github_list_files", arguments: { repo: "acme/website" } });
    expect(text(files)).toContain("Gekürzt auf 1 von 2 Einträgen");
    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(entry?.details).toMatchObject({ results: 1, truncated: true, total: 2 });
    const changed = (await listAudit(sql, { category: "admin" })).find((candidate) => candidate.action === "rules.changed");
    expect(changed?.details).toMatchObject({ changes: { maxRecords: { from: 100, to: 1 } } });
    await api("anna", "PUT", "/api/admin/rules", { ...input });
  });

  it("begrenzt Schreibvorgänge pro MCP, nur strenger als global", async () => {
    expect((await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { rules: { maxRecords: null, maxWritesPerHour: 50, workingHours: null } })).status).toBe(400);
    await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { rules: { maxRecords: null, maxWritesPerHour: 3, workingHours: null } });
    // Bisher drei Schreibvorgänge in dieser Stunde: Issue, Entwurfs-PR, Merge.
    const blocked = await client.callTool({ name: "github_comment", arguments: { repo: "acme/website", number: 1, body: "Danke!" } });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toMatch(/Schreiblimit erreicht \(3 pro Stunde\), wieder möglich ab \d\d:\d\d Uhr/);
    // Lesen ist davon nicht betroffen.
    expect((await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } })).isError).toBeFalsy();
    await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { rules: { maxRecords: null, maxWritesPerHour: null, workingHours: null } });
    expect((await client.callTool({ name: "github_comment", arguments: { repo: "acme/website", number: 1, body: "Danke!" } })).isError).toBeFalsy();
  });

  it("sperrt außerhalb der Arbeitszeit", async () => {
    const today = localTime(new Date(), "Europe/Berlin").day;
    const otherDay = (today % 7) + 1;
    await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, {
      rules: { maxRecords: null, maxWritesPerHour: null, workingHours: { days: [otherDay], start: "00:00", end: "23:59" } },
    });
    const blocked = await client.callTool({ name: "github_list_issues", arguments: { repo: "acme/website" } });
    expect(blocked.isError).toBe(true);
    expect(text(blocked)).toContain("Zugriff nur zu Arbeitszeiten");
    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(entry?.details).toMatchObject({ outcome: "blocked", reason: "outside_working_hours" });
    await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { rules: { maxRecords: null, maxWritesPerHour: null, workingHours: null } });
  });

  it("hält die Log-Kette intakt", async () => {
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true });
  });
});
