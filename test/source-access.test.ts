import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { effectiveRights } from "../src/mcp/permissions.js";
import type { McpScope } from "../src/mcp/mcps.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, testDb, testDeps } from "./helpers.js";

/** Zugriff pro Person und Quelle: „Wie global“ (Standard), „Angepasst“, „Kein Zugriff“. */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
const people: Record<string, { id: string; cookie: string }> = {};
const objects: Record<string, string> = {};
let sourceId = "";

async function person(key: string, role: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash) values (${`${key}@firma.test`}, ${key}, ${role}, 'x') returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}` };
}

async function object(name: string, classification: string, fields: { parent?: string; owner?: string } = {}) {
  const [row] = await sql<{ id: string }[]>`
    insert into source_objects (source_id, external_id, kind, name, classification, parent_id, owner_user_id)
    values (${sourceId}, ${name}, 'folder', ${name}, ${classification}, ${fields.parent ?? null}, ${fields.owner ?? null}) returning id`;
  objects[name] = row!.id;
}

async function api(who: string, method: "GET" | "PUT", url: string, payload?: object) {
  const response = await app.inject({ method, url, headers: { cookie: people[who]!.cookie, origin: "http://data-town.test" }, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, json: response.json() as Record<string, unknown> };
}

const setMode = (who: string, target: string, mode: string) => api(who, "PUT", "/api/admin/source-access", { userId: people[target]!.id, sourceId, mode });
const grant = (target: string, name: string, level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people[target]!.id, objectId: objects[name], level });
const area = (name: string, level: string) => api("anna", "PUT", `/api/admin/areas/${objects[name]}`, { level });

/** Was ein MCP der Person mit allen Aktionen wirklich darf. */
async function allowed(who: string): Promise<Record<string, string>> {
  const scope: McpScope = { template: "read_draft_execute", customActions: [], sourceIds: null, objectLevels: {} };
  const rights = await effectiveRights(sql, { userId: people[who]!.id, scope });
  return Object.fromEntries(rights.objects.filter((o) => o.read.allowed).map((o) => [o.object.name, o.draft.allowed ? "draft" : "read"]));
}

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  app = buildServer(testDeps(sql), { uiDir: "/nicht/vorhanden" });
  await person("anna", "admin");
  await person("ben", "mitarbeiter");
  await person("mia", "mitarbeiter");
  const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, access_level) values ('nextcloud', 'Cloud', 'draft') returning id`;
  sourceId = source!.id;
  await object("Projekte", "internal");
  await object("Projekte/Alt", "internal", { parent: objects.Projekte });
  await object("Neu", "unclassified");
  await object("Gehälter", "blocked");
  await object("Post von Mia", "personal", { owner: people.mia!.id });
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Zugriff pro Person und Quelle", () => {
  it("gibt mit „Wie global“ ohne Weiteres die Rechte der Quelle, Einstufung und Grenzen gelten weiter", async () => {
    expect((await area("Projekte/Alt", "read")).status).toBe(200);
    expect(await allowed("ben")).toEqual({ Projekte: "draft", "Projekte/Alt": "read" });
    // Eine Änderung an der Quelle wirkt sofort für alle.
    await area("Projekte/Alt", "none");
    expect(await allowed("ben")).toEqual({ Projekte: "draft" });
    await area("Projekte/Alt", "read");
  });

  it("gibt ein persönliches Postfach mit „Wie global“ nur der Person, der es gehört", async () => {
    expect(await allowed("mia")).toEqual({ Projekte: "draft", "Projekte/Alt": "read", "Post von Mia": "draft" });
    expect(await allowed("ben")).not.toHaveProperty("Post von Mia");
  });

  it("zeigt Mitarbeitern in Stadt und eigenen Rechten dasselbe, was der MCP darf", async () => {
    const city = (await api("ben", "GET", "/api/city")).json as { sources: { objects: { name: string }[] }[] };
    expect(city.sources[0]!.objects.map((o) => o.name).sort()).toEqual(["Projekte", "Projekte/Alt"]);
    const mine = (await api("ben", "GET", "/api/my/grants")).json as { grants: { object: string; write: boolean }[] };
    expect(mine.grants.map((g) => [g.object, g.write])).toEqual([["Projekte", true], ["Projekte/Alt", false]]);
  });

  it("lehnt einzelne Rechte ab, solange nicht „Angepasst“ gewählt ist", async () => {
    expect((await grant("ben", "Projekte", "read")).status).toBe(409);
  });

  it("übernimmt beim Wechsel auf „Angepasst“ die Rechte der Quelle und lässt sie dann einzeln ändern", async () => {
    const before = await allowed("ben");
    expect((await setMode("anna", "ben", "custom")).json).toEqual({ changed: true });
    expect(await allowed("ben")).toEqual(before);
    expect((await grant("ben", "Projekte", "read")).status).toBe(200);
    expect(await allowed("ben")).toEqual({ Projekte: "read", "Projekte/Alt": "read" });
    // Neu Eingestuftes kommt bei „Angepasst“ nicht von selbst dazu, bei „Wie global“ schon.
    await sql`update source_objects set classification = 'internal' where id = ${objects.Neu!}`;
    expect(await allowed("ben")).not.toHaveProperty("Neu");
    expect(await allowed("mia")).toHaveProperty("Neu");
  });

  it("sperrt mit „Kein Zugriff“ alles und stellt die Anpassung danach wieder her", async () => {
    await setMode("anna", "ben", "none");
    expect(await allowed("ben")).toEqual({});
    expect((await api("ben", "GET", "/api/city")).json.sources).toEqual([]);
    expect((await grant("ben", "Projekte", "read")).status).toBe(409);
    await setMode("anna", "ben", "global");
    expect(await allowed("ben")).toMatchObject({ Projekte: "draft", Neu: "draft" });
    await setMode("anna", "ben", "custom");
    expect(await allowed("ben")).toEqual({ Projekte: "read", "Projekte/Alt": "read" });
  });

  it("lässt nur Admins ändern; den eigenen Zugriff erweitert ein anderer Admin, sonst wird er markiert", async () => {
    expect((await setMode("ben", "ben", "global")).status).toBe(403);
    await person("carl", "admin");
    expect((await setMode("anna", "anna", "none")).status).toBe(200);
    expect((await setMode("anna", "anna", "global")).status).toBe(403);
    expect(await allowed("anna")).toEqual({});
    expect((await setMode("carl", "anna", "global")).status).toBe(200);
    await setMode("anna", "anna", "none");
    await sql`update users set active = false where id = ${people.carl!.id}`;
    expect((await setMode("anna", "anna", "global")).status).toBe(200);
    const logged = (await listAudit(sql, { category: "admin" })).filter((entry) => entry.action === "access.changed" && entry.details.selfGranted);
    expect(logged.map((entry) => entry.details)).toMatchObject([{ user: "anna", source: "Cloud", from: "none", to: "global" }]);
  });
});
