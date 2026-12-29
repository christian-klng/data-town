import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M4b „Nextcloud bearbeiten“, Ende-zu-Ende über echtes HTTP und einen MCP-Client aus dem offiziellen SDK gegen eine
 * nachgebaute Nextcloud mit Versionen, Papierkorb, Sperren und ETags (KONZEPT.md, Abschnitt 8, „Nextcloud bearbeiten“):
 * Bearbeiten nur mit passender Version, nie über eine gleichzeitige Änderung hinweg, Verschieben nie lockerer
 * eingestuft, geteilte Ordner anderer bleiben, ohne Versionen bzw. Papierkorb kein Bearbeiten bzw. Löschen.
 */

const sql = testDb();
let cloud: FakeNextcloud;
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
const content = (path: string) => cloud.state.files.get(path)?.content?.toString("utf8");
/** Versionskennung aus der Antwort von nextcloud_read_file. */
const versionOf = (result: Record<string, unknown>) => /Version: ([^ ]+) \(zum Bearbeiten/.exec(text(result))?.[1] ?? "";

interface ObjectRow {
  id: string;
  name: string;
  parent_id: string | null;
  classification: string;
  classification_inherited: boolean;
  missing_since: Date | null;
}

async function objectsOf(sourceId: string): Promise<Record<string, ObjectRow>> {
  const rows = await sql<ObjectRow[]>`
    select id, name, parent_id, classification, classification_inherited, missing_since from source_objects where source_id = ${sourceId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row]));
}

beforeAll(async () => {
  cloud = await startFakeNextcloud();
  cloud.add("Projekte", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Projekte/Plan.md", { content: "# Plan\nAlpha\nBeta\nBeta\n", contentType: "text/markdown", permissions: "RGDNVW" });
  cloud.add("Projekte/Lang.md", { content: `# Lang\n${"x".repeat(120_000)}\nEnde\n`, contentType: "text/markdown", permissions: "RGDNVW" });
  cloud.add("Projekte/Bild.png", { content: "PNG", contentType: "image/png", permissions: "RGDNVW" });
  cloud.add("Projekte/Unterordner", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Projekte/Unterordner/Notiz.txt", { content: "Notiz", permissions: "RGDNVW" });
  cloud.add("Personal", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Personal/Liste.csv", { content: "Name;Telefon\nMax;123", contentType: "text/csv", permissions: "RGDNVW" });
  cloud.add("Öffentlich", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Gesperrt", { dir: true, permissions: "RGDNVCK" });
  // Von jemand anderem mit dem Konto geteilt: S an der Freigabe und an allem darin.
  cloud.add("Geteilt", { dir: true, permissions: "SRGDNVCK" });
  cloud.add("Geteilt/Notiz.txt", { content: "Geteilte Notiz", permissions: "SRGDNVW" });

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

describe("M4b: Nextcloud bearbeiten", () => {
  let sourceId = "";
  let objects: Record<string, ObjectRow> = {};
  let mcpId = "";
  let client: Client;

  it("geht bei Nextcloud bis ⚡ (mit zweiter Person) und prüft Versionen und Papierkorb", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD, accessLevel: "draft" });
    expect(created.status).toBe(200);
    sourceId = (created.json.source as { id: string }).id;
    const checks = (created.json.source as { healthChecks: { id: string; status: string; message: string }[] }).healthChecks;
    expect(checks.find((check) => check.id === "versions")).toMatchObject({ status: "green" });
    expect(checks.find((check) => check.id === "versions")!.message).toContain("dünnt die Nextcloud");
    expect(checks.find((check) => check.id === "trash")).toMatchObject({ status: "green" });

    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" })).json).toMatchObject({ pending: true });
    expect((await api("paula", "POST", `/api/admin/sources/${sourceId}/access/approve`)).status).toBe(200);

    objects = await objectsOf(sourceId);
    const classify = (names: string[], classification: string) =>
      api("anna", "POST", "/api/admin/objects/classify", { ids: names.map((name) => objects[name]!.id), classification });
    await classify(["Projekte", "Geteilt"], "internal");
    await classify(["Personal"], "personal");
    await classify(["Öffentlich"], "public");
    await classify(["Gesperrt"], "blocked");
    for (const name of ["Projekte", "Personal", "Öffentlich", "Geteilt"]) {
      const granted = await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects[name]!.id, level: "execute" });
      expect(granted.status, name).toBe(200);
    }

    const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude Cloud", template: "read_draft_execute" });
    mcpId = (mcp.json.mcp as { id: string }).id;
    expect((await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`)).status).toBe(200);
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
    expect(await toolNames(client)).toEqual(
      expect.arrayContaining([
        "nextcloud_edit_file",
        "nextcloud_replace_file",
        "nextcloud_rename_file",
        "nextcloud_create_folder",
        "nextcloud_rename_folder",
        "nextcloud_move",
        "nextcloud_delete",
      ]),
    );
  });

  it("ändert eine Textstelle mit passender Version; die alte Version bleibt, die neue trägt ein Label", async () => {
    const read = await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Projekte/Plan.md" } });
    const version = versionOf(read);
    expect(version).not.toBe("");
    const edited = await client.callTool({
      name: "nextcloud_edit_file",
      arguments: { path: "Projekte/Plan.md", version, old_text: "Alpha", new_text: "Alpha (geprüft)" },
    });
    expect(edited.isError).toBeFalsy();
    expect(text(edited)).toContain("Neue Version");
    expect(content("Projekte/Plan.md")).toBe("# Plan\nAlpha (geprüft)\nBeta\nBeta\n");
    const file = cloud.state.files.get("Projekte/Plan.md")!;
    expect(file.versions.map((entry) => entry.toString("utf8"))).toEqual(["# Plan\nAlpha\nBeta\nBeta\n"]);
    expect(file.label).toBe("Data Town für Ben Mitarbeiter · MCP Claude Cloud");
    // Keine Fußzeile beim Bearbeiten.
    expect(content("Projekte/Plan.md")).not.toContain("Über Data Town");

    // Im Log stehen Bereich und Kennung der Datei, nie Text oder Dateiname.
    const [entry] = await sql<{ details: Record<string, unknown> }[]>`
      select details from audit_log where action = 'mcp.tool_call' and details->>'tool' = 'nextcloud_edit_file' order by id desc limit 1`;
    expect(entry!.details).toMatchObject({ outcome: "allowed", object: "Projekte", refs: [`fileid:${file.fileId}`], params: {} });
    expect(JSON.stringify(entry)).not.toMatch(/geprüft|Plan\.md/);
  });

  it("lehnt ab, wenn die Datei inzwischen geändert wurde, gesperrt ist oder die Stelle nicht eindeutig ist", async () => {
    const version = versionOf(await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Projekte/Plan.md" } }));
    cloud.edit("Projekte/Plan.md", "# Plan\nAlpha (geprüft)\nBeta\nBeta\nVon Anna ergänzt\n");
    const stale = await client.callTool({ name: "nextcloud_edit_file", arguments: { path: "Projekte/Plan.md", version, old_text: "Alpha", new_text: "Gamma" } });
    expect(stale.isError).toBe(true);
    expect(text(stale)).toContain("inzwischen geändert");
    expect(content("Projekte/Plan.md")).toContain("Von Anna ergänzt");

    const fresh = versionOf(await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Projekte/Plan.md" } }));
    const twice = await client.callTool({ name: "nextcloud_edit_file", arguments: { path: "Projekte/Plan.md", version: fresh, old_text: "Beta", new_text: "Gamma" } });
    expect(text(twice)).toContain("2-mal");

    cloud.state.locked.add("Projekte/Plan.md");
    const locked = await client.callTool({ name: "nextcloud_replace_file", arguments: { path: "Projekte/Plan.md", version: fresh, content: "neu" } });
    expect(locked.isError).toBe(true);
    expect(text(locked)).toContain("gesperrt");
    cloud.state.locked.delete("Projekte/Plan.md");
    expect(content("Projekte/Plan.md")).toContain("Von Anna ergänzt");

    const image = await client.callTool({ name: "nextcloud_edit_file", arguments: { path: "Projekte/Bild.png", version: "x", old_text: "P", new_text: "Q" } });
    expect(text(image)).toContain("keine Textdatei");
  });

  it("ersetzt nur vollständig gelesene Dateien ganz, lange nur stellenweise", async () => {
    const read = await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Projekte/Lang.md" } });
    expect(text(read)).toContain("nur einzelne Textstellen");
    const version = versionOf(read);
    const whole = await client.callTool({ name: "nextcloud_replace_file", arguments: { path: "Projekte/Lang.md", version, content: "kurz" } });
    expect(whole.isError).toBe(true);
    expect(text(whole)).toContain("zu lang");
    const passage = await client.callTool({ name: "nextcloud_edit_file", arguments: { path: "Projekte/Lang.md", version, old_text: "Ende", new_text: "Schluss" } });
    expect(passage.isError).toBeFalsy();
    expect(content("Projekte/Lang.md")).toMatch(/x\nSchluss\n$/);
  });

  it("verschiebt nie in lockerer eingestufte Ordner und nie nach 🔴; geteilte Ordner anderer bleiben", async () => {
    const before = cloud.requests.filter((request) => request.startsWith("MOVE")).length;
    const looser = await client.callTool({ name: "nextcloud_move", arguments: { path: "Personal/Liste.csv", to_folder: "Projekte" } });
    expect(looser.isError).toBe(true);
    expect(text(looser)).toContain("lockerer eingestuft");
    const blocked = await client.callTool({ name: "nextcloud_move", arguments: { path: "Projekte/Plan.md", to_folder: "Gesperrt" } });
    expect(text(blocked)).toContain("Nicht gefunden: Gesperrt");
    const shared = await client.callTool({ name: "nextcloud_move", arguments: { path: "Geteilt", to_folder: "Projekte" } });
    expect(text(shared)).toContain("wird nie verschoben");
    expect(cloud.requests.filter((request) => request.startsWith("MOVE")).length).toBe(before);

    // Innerhalb einer Freigabe geht es: eine Datei aus „Geteilt“ (⚪) nach „Projekte“ (⚪).
    const inside = await client.callTool({ name: "nextcloud_move", arguments: { path: "Geteilt/Notiz.txt", to_folder: "Projekte" } });
    expect(inside.isError).toBeFalsy();
    expect(content("Projekte/Notiz.txt")).toBe("Geteilte Notiz");
    // Strenger geht: ⚪ nach 🟡.
    const stricter = await client.callTool({ name: "nextcloud_move", arguments: { path: "Projekte/Notiz.txt", to_folder: "Personal" } });
    expect(stricter.isError).toBeFalsy();
    expect(content("Personal/Notiz.txt")).toBe("Geteilte Notiz");
  });

  it("verschiebt einen Ordner: Pfad und Elternobjekt ziehen sofort nach, die Einstufung bleibt als eigene", async () => {
    const looser = await client.callTool({ name: "nextcloud_move", arguments: { path: "Projekte/Unterordner", to_folder: "Öffentlich" } });
    expect(text(looser)).toContain("lockerer eingestuft");
    const moved = await client.callTool({ name: "nextcloud_move", arguments: { path: "Projekte/Unterordner", to_folder: "Personal" } });
    expect(moved.isError).toBeFalsy();
    expect(content("Personal/Unterordner/Notiz.txt")).toBe("Notiz");
    const after = await objectsOf(sourceId);
    expect(after["Projekte/Unterordner"]).toBeUndefined();
    expect(after["Personal/Unterordner"]).toMatchObject({
      id: objects["Projekte/Unterordner"]!.id,
      parent_id: objects.Personal!.id,
      classification: "internal",
      classification_inherited: false,
    });
    // Sofort lesbar am neuen Ort, ohne Synchronisierung.
    const read = await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Personal/Unterordner/Notiz.txt" } });
    expect(text(read)).toContain("Notiz");
  });

  it("benennt um und legt Ordner an, ohne zu überschreiben", async () => {
    const folder = await client.callTool({ name: "nextcloud_rename_folder", arguments: { path: "Personal/Unterordner", new_name: "Archiv" } });
    expect(folder.isError).toBeFalsy();
    expect((await objectsOf(sourceId))["Personal/Archiv"]).toMatchObject({ id: objects["Projekte/Unterordner"]!.id });

    const clash = await client.callTool({ name: "nextcloud_rename_file", arguments: { path: "Personal/Notiz.txt", new_name: "Liste.csv" } });
    expect(text(clash)).toContain("gibt es schon");
    expect(content("Personal/Liste.csv")).toBe("Name;Telefon\nMax;123");
    const file = await client.callTool({ name: "nextcloud_rename_file", arguments: { path: "Personal/Notiz.txt", new_name: "Notiz alt.txt" } });
    expect(file.isError).toBeFalsy();
    expect(content("Personal/Notiz alt.txt")).toBe("Geteilte Notiz");
    const escape = await client.callTool({ name: "nextcloud_rename_file", arguments: { path: "Personal/Notiz alt.txt", new_name: "../Öffentlich/x.txt" } });
    expect(escape.isError).toBe(true);

    const created = await client.callTool({ name: "nextcloud_create_folder", arguments: { folder: "Projekte", name: "2027" } });
    expect(created.isError).toBeFalsy();
    expect(cloud.state.files.get("Projekte/2027")?.dir).toBe(true);
    const again = await client.callTool({ name: "nextcloud_create_folder", arguments: { folder: "Projekte", name: "2027" } });
    expect(text(again)).toContain("gibt es schon");
  });

  it("löscht nur in den Papierkorb, nie die Freigabe eines anderen", async () => {
    const shared = await client.callTool({ name: "nextcloud_delete", arguments: { path: "Geteilt" } });
    expect(text(shared)).toContain("wird nie gelöscht");
    expect(cloud.state.files.has("Geteilt")).toBe(true);

    const file = await client.callTool({ name: "nextcloud_delete", arguments: { path: "Personal/Notiz alt.txt" } });
    expect(file.isError).toBeFalsy();
    expect(cloud.state.trash.map((entry) => entry.path)).toContain("Personal/Notiz alt.txt");

    const folder = await client.callTool({ name: "nextcloud_delete", arguments: { path: "Personal/Archiv" } });
    expect(folder.isError).toBeFalsy();
    expect(cloud.state.trash.map((entry) => entry.path)).toEqual(expect.arrayContaining(["Personal/Archiv", "Personal/Archiv/Notiz.txt"]));
    expect((await objectsOf(sourceId))["Personal/Archiv"]!.missing_since).not.toBeNull();
  });

  it("ohne Versionen kein Bearbeiten, ohne Papierkorb kein Löschen: Ampel gelb, Aktion „nicht möglich“", async () => {
    cloud.state.capabilities.versioning = false;
    cloud.state.capabilities.undelete = false;
    const synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    const checks = (synced.json.source as { healthChecks: { id: string; status: string }[] }).healthChecks;
    expect(checks.find((check) => check.id === "versions")).toMatchObject({ status: "yellow" });
    expect(checks.find((check) => check.id === "trash")).toMatchObject({ status: "yellow" });

    const names = await toolNames(client);
    for (const name of ["nextcloud_edit_file", "nextcloud_replace_file", "nextcloud_delete"]) expect(names).not.toContain(name);
    for (const name of ["nextcloud_write_file", "nextcloud_rename_file", "nextcloud_move"]) expect(names).toContain(name);

    const city = await api("anna", "GET", "/api/city");
    const source = (city.json.sources as { id: string; actions: { id: string; unavailable: string | null }[] }[]).find((entry) => entry.id === sourceId)!;
    expect(source.actions.find((action) => action.id === "files.edit")!.unavailable).toBe("In der Nextcloud sind Versionen aus");
    expect(source.actions.find((action) => action.id === "files.delete")!.unavailable).toBe("In der Nextcloud ist der Papierkorb aus");
    expect(source.actions.find((action) => action.id === "files.create")!.unavailable).toBeNull();

    // Wer das Werkzeug noch kennt, kommt trotzdem nicht durch: Data Town kennt es für dieses MCP gerade nicht.
    const version = versionOf(await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Projekte/Plan.md" } }));
    await expect(
      client.callTool({ name: "nextcloud_edit_file", arguments: { path: "Projekte/Plan.md", version, old_text: "Alpha", new_text: "x" } }),
    ).rejects.toThrow();
    expect(content("Projekte/Plan.md")).toContain("Alpha");

    cloud.state.capabilities.versioning = true;
    cloud.state.capabilities.undelete = true;
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(await toolNames(client)).toEqual(expect.arrayContaining(["nextcloud_edit_file", "nextcloud_delete"]));
  });

  it("verlangt ⚡ am alten Ort und ✏️ am Ziel; die Log-Kette bleibt gültig", async () => {
    // Ben hat auf „Öffentlich“ nur noch ✏️: Von dort verschieben geht nicht mehr, dorthin schon.
    await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects["Öffentlich"]!.id, level: "draft" });
    cloud.add("Öffentlich/Flyer.md", { content: "# Flyer", contentType: "text/markdown", permissions: "RGDNVW" });
    const from = await client.callTool({ name: "nextcloud_move", arguments: { path: "Öffentlich/Flyer.md", to_folder: "Projekte" } });
    expect(from.isError).toBe(true);
    expect(text(from)).toContain("⚡");
    await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: objects["Öffentlich"]!.id, level: "read" });
    cloud.add("Projekte/Logo.md", { content: "# Logo", contentType: "text/markdown", permissions: "RGDNVW" });
    // Auch strenger → lockerer bleibt verboten; hier fehlt aber schon ✏️ am Ziel.
    const to = await client.callTool({ name: "nextcloud_move", arguments: { path: "Projekte/Logo.md", to_folder: "Öffentlich" } });
    expect(to.isError).toBe(true);
    expect(text(to)).toContain("✏️");
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });

  it("nennt im Log keine Dateinamen, Pfade oder Meldungen der Quelle, nur Bereiche und Kennungen", async () => {
    const calls = await sql<{ details: Record<string, unknown> }[]>`
      select details from audit_log where action = 'mcp.tool_call' and details->>'tool' like 'nextcloud_%'`;
    const log = JSON.stringify(calls);
    expect(log).not.toMatch(/\.(md|txt|docx|png)\b/);
    expect(calls.every(({ details }) => !("message" in details) && !("written" in details))).toBe(true);
    const moved = calls.find(({ details }) => details.tool === "nextcloud_move" && details.outcome === "allowed");
    expect(moved?.details).toMatchObject({ refs: [expect.stringMatching(/^fileid:\d+$/)], destination: expect.any(String), destinationId: expect.any(String) });
    const created = calls.find(({ details }) => details.tool === "nextcloud_create_folder" && details.outcome === "allowed");
    expect(created?.details.refs).toEqual([expect.stringMatching(/^fileid:\d+$/)]);
  });
});
