import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { startWorker } from "../src/worker/worker.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

/**
 * M4c „Dateien über kurzlebige Adressen“, Ende-zu-Ende über echtes HTTP und einen MCP-Client (KONZEPT.md, Abschnitt 8):
 * Die KI holt sich über den MCP eine Adresse, lädt die Datei unverändert herunter, ersetzt sie per Upload nur mit
 * passender Version oder legt eine neue an. Jede Adresse gilt nur einmal und nur kurz; beim Einlösen werden die
 * Rechte erneut geprüft; im Log stehen Größe und Prüfsumme, nie der Inhalt.
 */

const sql = testDb();
let cloud: FakeNextcloud;
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: "admin" | "pruefer" | "mitarbeiter", name: string) {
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
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

const first = (result: Record<string, unknown>) => ((result.content as { text: string }[])[0]?.text ?? "");
const urlOf = (result: Record<string, unknown>) => /Adresse[^:]*: (\S+)/.exec(first(result))?.[1] ?? "";
const versionOf = (result: Record<string, unknown>) => /Version: ([^ \n]+)/.exec(first(result))?.[1] ?? "";
/** Bytes, die kein gültiges UTF-8 sind: Sie überstehen nur ein unverändertes Durchreichen. */
const DOCX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x01, 0x02]);
const NEW_DOCX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x99, 0x88]);
const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function lastTransfer() {
  const [entry] = await sql<{ actor_label: string; details: Record<string, unknown> }[]>`
    select actor_label, details from audit_log where action = 'mcp.file_transfer' order by id desc limit 1`;
  return entry!;
}

beforeAll(async () => {
  cloud = await startFakeNextcloud();
  cloud.add("Projekte", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Projekte/Angebot.docx", { content: DOCX, contentType: DOCX_TYPE, permissions: "RGDNVW" });
  cloud.add("Projekte/Notiz.txt", { content: "Notiz", permissions: "RGDNVW" });
  cloud.add("Gesperrt", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Gesperrt/Geheim.docx", { content: DOCX, contentType: DOCX_TYPE, permissions: "RGDNVW" });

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
  await person("paula", "pruefer", "Paula Prüferin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
});

afterAll(async () => {
  await app.close();
  await cloud.close();
  await sql.end();
});

describe("M4c: Dateien über kurzlebige Adressen", () => {
  let client: Client;
  let objects: Record<string, string> = {};

  it("bietet Herunterladen, neue Datei hochladen und Ersetzen an", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD, accessLevel: "draft" });
    expect(created.status).toBe(200);
    const sourceId = (created.json.source as { id: string }).id;
    const rows = await sql<{ id: string; name: string }[]>`select id, name from source_objects where source_id = ${sourceId}`;
    objects = Object.fromEntries(rows.map((row) => [row.name, row.id]));
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects.Projekte], classification: "internal" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects.Gesperrt], classification: "blocked" });
    expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects.Projekte, level: "draft" })).status).toBe(200);

    const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude Sandbox", template: "read_draft" });
    const mcpId = (mcp.json.mcp as { id: string }).id;
    // Ohne ⚡ braucht der MCP keine zweite Person.
    expect((mcp.json.mcp as { status: string }).status).toBe("active");
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["nextcloud_download_link", "nextcloud_upload_new_link", "nextcloud_upload_replace_link"]));
  });

  it("lädt eine Office-Datei unverändert herunter, nur einmal, und protokolliert Größe und Prüfsumme", async () => {
    const link = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Angebot.docx" } });
    expect(link.isError).toBeFalsy();
    expect(first(link)).toContain("gilt 5 Minuten, nur einmal");
    const url = urlOf(link);
    expect(url.startsWith(`${base}/dateien/`)).toBe(true);

    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(DOCX_TYPE);
    expect(response.headers.get("content-disposition")).toContain('filename="Angebot.docx"');
    expect(Buffer.from(await response.arrayBuffer()).equals(DOCX)).toBe(true);

    const entry = await lastTransfer();
    expect(entry.actor_label).toContain("Ben");
    expect(entry.details).toMatchObject({ outcome: "allowed", direction: "download", object: "Projekte", refs: [`fileid:${cloud.state.files.get("Projekte/Angebot.docx")!.fileId}`], bytes: DOCX.length, mcp: "Claude Sandbox" });
    expect(JSON.stringify(entry.details)).not.toContain("Angebot");
    expect(entry.details.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Die Adresse selbst steht nirgends im Log.
    const token = url.split("/").pop()!;
    const [row] = await sql<{ count: number }[]>`select count(*)::int as count from audit_log where details::text like ${`%${token}%`}`;
    expect(row!.count).toBe(0);

    // Eingelöst heißt gelöscht: Der Dateipfad bleibt nicht liegen.
    expect(await sql`select path from file_transfers`).toHaveLength(0);
    expect((await fetch(url)).status).toBe(404);
  });

  it("gibt für 🔴-Ordner keine Adresse aus", async () => {
    const link = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Gesperrt/Geheim.docx" } });
    expect(link.isError).toBe(true);
    expect(first(link)).toContain("Nicht gefunden");
  });

  it("ersetzt eine Datei per Upload nur mit passender Version; die alte bleibt in den Versionen", async () => {
    const download = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Angebot.docx" } });
    const version = versionOf(download);
    expect(version).not.toBe("");
    const link = await client.callTool({ name: "nextcloud_upload_replace_link", arguments: { path: "Projekte/Angebot.docx", version } });
    expect(link.isError).toBeFalsy();
    expect(first(link)).toContain("gilt 15 Minuten, nur einmal");
    const response = await fetch(urlOf(link), { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: NEW_DOCX });
    expect(response.status).toBe(201);
    const file = cloud.state.files.get("Projekte/Angebot.docx")!;
    expect(file.content!.equals(NEW_DOCX)).toBe(true);
    expect(file.versions.at(-1)!.equals(DOCX)).toBe(true);
    // Ohne genauen Typ im Upload bleibt der Typ der Datei.
    expect(file.contentType).toBe(DOCX_TYPE);
    expect(file.label).toBe("Data Town für Ben Mitarbeiter · MCP Claude Sandbox");
    expect((await lastTransfer()).details).toMatchObject({ outcome: "allowed", direction: "upload", bytes: NEW_DOCX.length });
  });

  it("lehnt das Ersetzen ab, wenn jemand die Datei inzwischen geändert hat", async () => {
    const download = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Notiz.txt" } });
    const link = await client.callTool({ name: "nextcloud_upload_replace_link", arguments: { path: "Projekte/Notiz.txt", version: versionOf(download) } });
    cloud.edit("Projekte/Notiz.txt", "Von einer Person geändert");
    const response = await fetch(urlOf(link), { method: "PUT", headers: { "content-type": "text/plain" }, body: "Von der KI" });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { message: string }).message).toContain("inzwischen geändert");
    expect(cloud.state.files.get("Projekte/Notiz.txt")!.content!.toString("utf8")).toBe("Von einer Person geändert");
    expect((await lastTransfer()).details).toMatchObject({ outcome: "error", direction: "upload" });
  });

  it("legt neue Dateien an und überschreibt nie", async () => {
    for (const expected of ["Projekte/Neu.pptx", "Projekte/Neu (2).pptx"]) {
      const link = await client.callTool({ name: "nextcloud_upload_new_link", arguments: { folder: "Projekte", name: "Neu.pptx" } });
      expect(link.isError).toBeFalsy();
      const response = await fetch(urlOf(link), { method: "PUT", headers: { "content-type": "application/vnd.ms-powerpoint" }, body: NEW_DOCX });
      expect(response.status).toBe(201);
      expect(((await response.json()) as { path: string }).path).toBe(expected);
      expect(cloud.state.files.get(expected)!.content!.equals(NEW_DOCX)).toBe(true);
    }
  });

  it("prüft die Rechte beim Einlösen erneut", async () => {
    const link = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Angebot.docx" } });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects.Projekte], classification: "blocked" });
    const response = await fetch(urlOf(link));
    expect(response.status).toBe(403);
    expect((await lastTransfer()).details).toMatchObject({ outcome: "blocked", reason: "not_allowed" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects.Projekte], classification: "internal" });
  });

  it("nimmt abgelaufene Adressen nicht mehr an", async () => {
    const link = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Angebot.docx" } });
    await sql`update file_transfers set expires_at = now() - interval '1 second'`;
    expect((await fetch(urlOf(link))).status).toBe(404);
    // Nicht eingelöste Adressen räumt der Worker beim nächsten Lebenszeichen weg, gültige bleiben.
    const valid = await client.callTool({ name: "nextcloud_download_link", arguments: { path: "Projekte/Angebot.docx" } });
    await sql`
      insert into file_transfers (token_hash, kind, grant_id, source_id, action_id, path, expires_at)
      select 'abgelaufen', kind, grant_id, source_id, action_id, 'Projekte/Alt.docx', now() - interval '1 second' from file_transfers limit 1`;
    const deps = testDeps(sql);
    const worker = await startWorker({ sql, config: deps.config, logger: silentLogger, vault: deps.vault });
    await worker.stop();
    expect((await sql<{ path: string }[]>`select path from file_transfers`).map((row) => row.path)).toEqual(["Projekte/Angebot.docx"]);
    expect((await fetch(urlOf(valid))).status).toBe(200);
    expect((await verifyAuditChain(sql)).ok).toBe(true);
    // Im ganzen Log steht kein Dateiname, auch nicht nach Uploads und Fehlern.
    const [named] = await sql<{ count: number }[]>`
      select count(*)::int as count from audit_log where category = 'mcp' and details::text ~ '\\.(docx|pptx|txt)'`;
    expect(named!.count).toBe(0);
  });
});
