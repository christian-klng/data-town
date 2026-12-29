import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { folder, mail, startFakeImap, type FakeImap } from "./fake-imap.js";
import { NC_APP_PASSWORD, NC_LOGIN_EMAIL, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/**
 * M4 „Mail und Nextcloud“, Ende-zu-Ende über echtes HTTP, einen echten IMAP-Client gegen einen nachgebauten
 * IMAP-Server und einen MCP-Client aus dem offiziellen SDK:
 * Ein MCP liest nur das eigene Postfach, legt Entwürfe ab und kann nicht senden. Nextcloud liest freigegebene
 * Ordner und legt neue Dateien in Ordnern mit ✏️ an, nie überschreibend. Konten werden über die E-Mail-Adresse zugeordnet.
 */

const sql = testDb();
let imap: FakeImap;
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

interface ObjectRow {
  id: string;
  name: string;
  kind: string;
  classification: string;
  classification_inherited: boolean;
  owner_user_id: string | null;
  parent_id: string | null;
  missing_since: Date | null;
}

async function objectsOf(sourceId: string): Promise<Record<string, ObjectRow>> {
  const rows = await sql<ObjectRow[]>`
    select id, name, kind, classification, classification_inherited, owner_user_id, parent_id, missing_since
    from source_objects where source_id = ${sourceId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row]));
}

const grant = (userId: string, objectId: string, level: string | null) => api("anna", "PUT", "/api/admin/grants", { userId, objectId, level });

beforeAll(async () => {
  imap = await startFakeImap();
  imap.state.mailboxes.set("ben@firma.test", {
    password: "ben-app-passwort",
    folders: new Map([
      [
        "INBOX",
        folder("\\Inbox", [
          { raw: mail({ from: "Max Muster <max@kunde.test>", to: "ben@firma.test", subject: "Angebot Website", body: "Hallo Ben, wir brauchen ein Angebot.", messageId: "<angebot-1@kunde.test>" }) },
          {
            raw: mail({
              from: "Eva <eva@kunde.test>",
              to: "ben@firma.test",
              subject: "Preisliste",
              body: "Anbei die Preise.",
              attachment: { name: "preise.csv", type: "text/csv", content: "Artikel;Preis\nBeratung;120" },
            }),
            flags: ["\\Seen"],
          },
        ]),
      ],
      ["Drafts", folder("\\Drafts")],
      ["Trash", folder("\\Trash")],
      ["Projekte", folder()],
      ["Privat", folder(undefined, [{ raw: mail({ from: "Arzt <praxis@arzt.test>", to: "ben@firma.test", subject: "Befund", body: "Vertraulich." }) }])],
    ]),
  });
  imap.state.mailboxes.set("mia@firma.test", {
    password: "mia-app-passwort",
    folders: new Map([
      ["INBOX", folder("\\Inbox", [{ raw: mail({ from: "Chef <chef@firma.test>", to: "mia@firma.test", subject: "Gehaltsgespräch", body: "Nur für Mia." }) }])],
      ["Drafts", folder("\\Drafts")],
      ["Trash", folder("\\Trash")],
    ]),
  });
  imap.state.mailboxes.set("info@firma.test", {
    password: "info-passwort",
    folders: new Map([
      ["INBOX", folder("\\Inbox", [{ raw: mail({ from: "Interessent <neu@kunde.test>", to: "info@firma.test", subject: "Anfrage", body: "Was kostet das?" }) }])],
      ["Drafts", folder("\\Drafts")],
      ["Trash", folder("\\Trash")],
    ]),
  });

  cloud = await startFakeNextcloud();
  cloud.add("Vertrieb", { dir: true, permissions: "SRGDNV" });
  cloud.add("Vertrieb/Angebote", { dir: true, permissions: "SRGDNV" });
  cloud.add("Vertrieb/Angebote/Angebot 2026.md", { content: "# Angebot 2026\nBeratung: 120 Euro pro Stunde", contentType: "text/markdown", permissions: "SRGDNV" });
  cloud.add("Vertrieb/Angebote/Logo.png", { content: "PNG", contentType: "image/png", permissions: "SRGDNV" });
  cloud.add("Vertrieb/Personal", { dir: true, permissions: "SRGDNV" });
  cloud.add("Vertrieb/Personal/Gehalt Angebot.txt", { content: "Gehalt: geheim", permissions: "SRGDNV" });
  cloud.add("Technik", { dir: true, permissions: "SRGDNVCK" });
  cloud.add("Technik/Handbuch.txt", { content: "Server neu starten.", permissions: "SRGDNVCK" });
  // Ein eigener Ordner des Kontos, nicht geteilt (kein S in den Rechten).
  cloud.add("Eigene Projekte", { dir: true, permissions: "RGDNVCK", shareTypes: [0, 3] });
  cloud.add("Eigene Projekte/Plan.md", { content: "# Plan", contentType: "text/markdown", permissions: "RGDNVCK" });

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
  await person("mia", "mitarbeiter", "Mia Mitarbeiterin");
});

afterAll(async () => {
  await app.close();
  await imap.close();
  await cloud.close();
  await sql.end();
});

describe("M4: Mail mit Master-User", () => {
  let sourceId = "";
  let objects: Record<string, ObjectRow> = {};
  let mcpId = "";
  let client: Client;

  const reconnect = async () => {
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
  };

  it("lehnt einen falschen Master-User und unverschlüsselte fremde Server ab", async () => {
    const body = {
      name: "Mail",
      host: "127.0.0.1",
      port: imap.port,
      security: "none",
      mode: "master",
      masterUser: "dt-master",
      masterPassword: "falsch",
      testMailbox: "ben@firma.test",
      accessLevel: "draft",
    };
    const wrong = await api("anna", "POST", "/api/admin/sources/imap", body);
    expect(wrong.status).toBe(400);
    expect(wrong.json.message).toContain("Master-User");
    const remote = await api("anna", "POST", "/api/admin/sources/imap", { ...body, host: "mail.firma.de", masterPassword: "master-geheim" });
    expect(remote.status).toBe(400);
    expect(remote.json.message).toContain("Unverschlüsselt");
    expect((await api("ben", "POST", "/api/admin/sources/imap", { ...body, masterPassword: "master-geheim" })).status).toBe(403);
  });

  it("richtet die Quelle ein und ordnet Postfächer automatisch über die E-Mail-Adresse zu", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/imap", {
      name: "Mail",
      host: "127.0.0.1",
      port: imap.port,
      security: "none",
      mode: "master",
      masterUser: "dt-master",
      masterPassword: "master-geheim",
      testMailbox: "ben@firma.test",
      accessLevel: "draft",
    });
    expect(created.status).toBe(200);
    const source = created.json.source as { id: string; healthStatus: string; health: { id: string; status: string; message: string }[] };
    sourceId = source.id;
    expect(created.json.result).toMatchObject({ status: "done", linked: 2 });
    // Unverschlüsselt (lokaler Testserver) ist gelb, sonst nichts.
    expect(source.healthStatus).toBe("yellow");

    const accounts = (await api("anna", "GET", `/api/admin/sources/${sourceId}/accounts`)).json.accounts as { login: string; origin: string; userId: string }[];
    expect(accounts.map((account) => [account.login, account.origin]).sort()).toEqual([
      ["ben@firma.test", "auto"],
      ["mia@firma.test", "auto"],
    ]);

    objects = await objectsOf(sourceId);
    const ben = objects["ben@firma.test"]!;
    expect(ben).toMatchObject({ kind: "mailbox", classification: "unclassified", owner_user_id: people.ben!.id, parent_id: null });
    expect(objects["ben@firma.test/INBOX"]).toMatchObject({ kind: "folder", classification: "unclassified", classification_inherited: true, parent_id: ben.id });
    expect(objects["mia@firma.test"]).toMatchObject({ owner_user_id: people.mia!.id });

    // Postfächer von Personen stehen dort wie alle anderen Objekte.
    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    expect((detail.json.objects as { name: string }[]).map((object) => object.name)).toEqual(expect.arrayContaining(["ben@firma.test", "mia@firma.test"]));

    // Im Log stehen persönliche Ordner nur als Anzahl, nie mit Namen.
    const log = JSON.stringify(await listAudit(sql, {}));
    expect(log).toContain("account.linked");
    expect(log).not.toContain("Privat");
  });

  it("vergibt Rechte auf ein Postfach erst nach der Einstufung", async () => {
    const early = await grant(people.ben!.id, objects["ben@firma.test"]!.id, "read");
    expect(early.status).toBe(400);
    expect(early.json.message).toContain("nicht eingestuft");
    const ids = [objects["ben@firma.test"]!.id, objects["mia@firma.test"]!.id];
    expect((await api("anna", "POST", "/api/admin/objects/classify", { ids, classification: "personal" })).status).toBe(200);
    expect((await objectsOf(sourceId))["ben@firma.test/INBOX"]).toMatchObject({ classification: "personal", classification_inherited: true });
  });

  it("schlägt für einen Ordner „Privat“ 🔴 vor, lässt ihn aber erben", async () => {
    const city = await api("anna", "GET", "/api/city");
    const sources = city.json.sources as { id: string; objects: { name: string; classification: string; inherited: boolean; suggestion: string | null }[] }[];
    const privat = sources.find((source) => source.id === sourceId)!.objects.find((object) => object.name === "ben@firma.test/Privat")!;
    expect(privat).toMatchObject({ classification: "personal", inherited: true, suggestion: "blocked" });
    // Übernehmen: 🔴 für den Ordner.
    const classified = await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["ben@firma.test/Privat"]!.id], classification: "blocked" });
    expect(classified.status).toBe(200);
    expect((await objectsOf(sourceId))["ben@firma.test/Privat"]).toMatchObject({ classification: "blocked", classification_inherited: false });
  });

  it("gibt Rechte auf ein Postfach der Person, der es zugeordnet ist", async () => {
    const own = await grant(people.ben!.id, objects["ben@firma.test"]!.id, "draft");
    expect(own.status).toBe(200);
    // Mia bekommt ihr eigenes Postfach nur lesend.
    expect((await grant(people.mia!.id, objects["mia@firma.test"]!.id, "read")).status).toBe(200);
  });

  it("bietet einem MCP „Lesen + Entwürfe“ Entwürfe, Markieren und Verschieben, aber kein Senden und kein Löschen", async () => {
    const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben", template: "read_draft" });
    mcpId = (created.json.mcp as { id: string }).id;
    await reconnect();
    const names = await toolNames(client);
    expect(names).toEqual(expect.arrayContaining(["mail_list_folders", "mail_search", "mail_read", "mail_read_attachment", "mail_save_draft", "mail_mark", "mail_move"]));
    expect(names).not.toContain("mail_delete");
    expect(names.filter((name) => /send|senden/i.test(name))).toEqual([]);
  });

  it("listet und liest nur das eigene Postfach, ohne 🔴-Ordner", async () => {
    const before = imap.logins.length;
    const folders = text(await client.callTool({ name: "mail_list_folders", arguments: {} }));
    expect(folders).toContain("ben@firma.test/INBOX");
    expect(folders).toContain("ben@firma.test/Drafts");
    expect(folders).not.toContain("mia@firma.test");
    expect(folders).not.toContain("Privat");
    // Auflisten kommt aus dem Katalog, ohne Anmeldung am Mailserver.
    expect(imap.logins.length).toBe(before);

    const search = await client.callTool({ name: "mail_search", arguments: { folder: "ben@firma.test/INBOX", from: "max" } });
    expect(search.isError).toBeFalsy();
    expect(text(search)).toContain("Angebot Website");
    expect(text(search)).not.toContain("Preisliste");

    const read = await client.callTool({ name: "mail_read", arguments: { folder: "ben@firma.test/INBOX", uid: 2 } });
    expect(text(read)).toContain("Anbei die Preise.");
    expect(text(read)).toContain("preise.csv");
    const attachment = await client.callTool({ name: "mail_read_attachment", arguments: { folder: "ben@firma.test/INBOX", uid: 2, attachment: 1 } });
    expect(text(attachment)).toContain("Beratung;120");
    // Lesen markiert nicht als gelesen.
    expect([...imap.state.mailboxes.get("ben@firma.test")!.folders.get("INBOX")!.messages[0]!.flags]).not.toContain("\\Seen");

    for (const target of ["mia@firma.test/INBOX", "ben@firma.test/Privat", "info@firma.test/INBOX"]) {
      const denied = await client.callTool({ name: "mail_search", arguments: { folder: target } });
      expect(denied.isError).toBe(true);
      expect(text(denied)).toContain("Nicht gefunden");
    }
    // Für Mia und den 🔴-Ordner wurde am Mailserver nichts geöffnet.
    expect(imap.logins.slice(before).map((login) => login.mailbox)).not.toContain("mia@firma.test");
    expect(imap.commands.filter((command) => command.args.includes("Privat"))).toEqual([]);
  });

  it("legt eine Antwort als Entwurf im Entwürfe-Ordner ab, mit Fußzeile, ohne zu senden", async () => {
    const inbox = imap.state.mailboxes.get("ben@firma.test")!.folders.get("INBOX")!;
    const inboxBefore = inbox.messages.length;
    const result = await client.callTool({
      name: "mail_save_draft",
      arguments: { mailbox: "ben@firma.test", body: "Hallo Max, anbei unser Angebot.", replyToFolder: "ben@firma.test/INBOX", replyToUid: 1 },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Entwurf gespeichert in ben@firma.test/Drafts");
    expect(text(result)).toContain("nicht gesendet");

    const drafts = imap.state.mailboxes.get("ben@firma.test")!.folders.get("Drafts")!.messages;
    expect(drafts).toHaveLength(1);
    expect([...drafts[0]!.flags]).toEqual(expect.arrayContaining(["\\Draft", "\\Seen"]));
    const raw = drafts[0]!.raw.toString("utf8");
    expect(raw).toContain("In-Reply-To: <angebot-1@kunde.test>");
    expect(raw).toContain("Subject: Re: Angebot Website");
    expect(raw).toContain("To: Max Muster <max@kunde.test>");
    expect(Buffer.from(raw.split("\r\n\r\n").slice(1).join("").replace(/\s+/g, ""), "base64").toString("utf8")).toContain(
      "Über Data Town erstellt für Ben Mitarbeiter · MCP Claude von Ben",
    );
    expect(inbox.messages.length).toBe(inboxBefore);
    // Am Server kam nur ein APPEND in den Entwürfe-Ordner an, kein anderes Schreiben.
    const writes = imap.commands.filter((command) => ["APPEND", "STORE", "UID STORE", "MOVE", "UID MOVE", "COPY", "UID COPY", "EXPUNGE"].includes(command.command));
    expect(writes.map((command) => command.command)).toEqual(["APPEND"]);
    expect(writes[0]!.args).toContain("Drafts");

    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(entry?.details).toMatchObject({ outcome: "allowed", level: "draft", action: "drafts.save", object: "ben@firma.test" });
    expect(JSON.stringify(entry)).not.toContain("anbei unser Angebot");

    // Entwürfe gehen nur in ein Postfach mit ✏️.
    const foreign = await client.callTool({ name: "mail_save_draft", arguments: { mailbox: "mia@firma.test", body: "Hallo" } });
    expect(foreign.isError).toBe(true);
  });

  it("markiert und verschiebt nur zwischen Ordnern mit ✏️, nie nach 🔴", async () => {
    const marked = await client.callTool({ name: "mail_mark", arguments: { folder: "ben@firma.test/INBOX", uids: [1], flagged: true } });
    expect(marked.isError).toBeFalsy();
    const inbox = imap.state.mailboxes.get("ben@firma.test")!.folders.get("INBOX")!;
    expect([...inbox.messages.find((message) => message.uid === 1)!.flags]).toContain("\\Flagged");

    const blocked = await client.callTool({ name: "mail_move", arguments: { folder: "ben@firma.test/INBOX", uids: [1], targetFolder: "ben@firma.test/Privat" } });
    expect(blocked.isError).toBe(true);
    expect(imap.state.mailboxes.get("ben@firma.test")!.folders.get("Privat")!.messages).toHaveLength(1);

    const moved = await client.callTool({ name: "mail_move", arguments: { folder: "ben@firma.test/INBOX", uids: [2], targetFolder: "ben@firma.test/Projekte" } });
    expect(moved.isError).toBeFalsy();
    expect(text(moved)).toContain("1 Mail(s) nach ben@firma.test/Projekte verschoben");
    expect(imap.state.mailboxes.get("ben@firma.test")!.folders.get("Projekte")!.messages).toHaveLength(1);
  });

  it("vererbt Rechte nach unten, mit Ausnahme pro Ordner", async () => {
    // Ausnahme: Ben soll in „Projekte“ nichts dürfen, obwohl das Postfach ✏️ hat.
    const exception = await grant(people.ben!.id, objects["ben@firma.test/Projekte"]!.id, "none");
    expect(exception.status).toBe(200);
    const denied = await client.callTool({ name: "mail_search", arguments: { folder: "ben@firma.test/Projekte" } });
    expect(denied.isError).toBe(true);
    // Zurück auf geerbt.
    expect((await grant(people.ben!.id, objects["ben@firma.test/Projekte"]!.id, "inherit")).status).toBe(200);
    const allowed = await client.callTool({ name: "mail_search", arguments: { folder: "ben@firma.test/Projekte" } });
    expect(text(allowed)).toContain("Preisliste");
  });

  it("übernimmt neue Unterordner sofort mit geerbter Einstufung und schlägt bei heiklen Namen 🔴 vor", async () => {
    imap.state.mailboxes.get("ben@firma.test")!.folders.set("Projekte/Gehalt", folder());
    const synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(synced.status).toBe(200);
    objects = await objectsOf(sourceId);
    expect(objects["ben@firma.test/Projekte/Gehalt"]).toMatchObject({
      classification: "personal",
      classification_inherited: true,
      parent_id: objects["ben@firma.test/Projekte"]!.id,
    });
    // Der Vorschlag steht am Objekt; bei persönlichen Ordnern nicht im Sync-Ergebnis (das ins Log geht).
    expect(synced.json.result).toMatchObject({ suggestions: [] });
    const city = await api("anna", "GET", "/api/city");
    const sources = city.json.sources as { id: string; objects: { name: string; suggestion: string | null }[] }[];
    expect(sources.find((source) => source.id === sourceId)!.objects.find((object) => object.name === "ben@firma.test/Projekte/Gehalt")).toMatchObject({
      suggestion: "blocked",
    });
  });

  it("schaltet ⚡ Löschen nur mit einer zweiten Person frei und verschiebt in den Papierkorb", async () => {
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" })).json).toMatchObject({ pending: true });
    expect((await api("paula", "POST", `/api/admin/sources/${sourceId}/access/approve`)).json.source).toMatchObject({ accessLevel: "execute" });
    expect((await grant(people.ben!.id, objects["ben@firma.test"]!.id, "execute")).status).toBe(200);
    expect(await toolNames(client)).not.toContain("mail_delete");
    await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { template: "read_draft_execute" });
    await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "mail_delete")?.annotations).toMatchObject({ destructiveHint: true });

    const deleted = await client.callTool({ name: "mail_delete", arguments: { folder: "ben@firma.test/Projekte", uids: [1] } });
    expect(deleted.isError).toBeFalsy();
    const box = imap.state.mailboxes.get("ben@firma.test")!;
    expect(box.folders.get("Projekte")!.messages).toHaveLength(0);
    expect(box.folders.get("Trash")!.messages).toHaveLength(1);
    // Aus dem Papierkorb löscht data-town nicht endgültig.
    const again = await client.callTool({ name: "mail_delete", arguments: { folder: "ben@firma.test/Trash", uids: [1] } });
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("schon im Papierkorb");
    expect(box.folders.get("Trash")!.messages).toHaveLength(1);
    expect(imap.commands.map((command) => command.command)).not.toContain("EXPUNGE");
  });

  it("gibt das Postfach einer Person für Kollegen frei; das Recht übersteht die Synchronisierung", async () => {
    const mailbox = objects["mia@firma.test"]!.id;
    expect((await grant(people.ben!.id, mailbox, "read")).status).toBe(200);
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`)).status).toBe(200);
    const allowed = await client.callTool({ name: "mail_search", arguments: { folder: "mia@firma.test/INBOX" } });
    expect(allowed.isError).toBeFalsy();
    // Nur lesen: Entwürfe im Postfach der Kollegin gehen nicht.
    const draft = await client.callTool({ name: "mail_save_draft", arguments: { mailbox: "mia@firma.test", to: ["max@kunde.test"], subject: "x", body: "x" } });
    expect(draft.isError).toBe(true);
    // Ben sieht es in seiner Stadt, nach dem Entzug nicht mehr.
    const seen = async () => JSON.stringify((await api("ben", "GET", "/api/city")).json.sources);
    expect(await seen()).toContain("mia@firma.test");
    expect((await grant(people.ben!.id, mailbox, "none")).status).toBe(200);
    expect(await seen()).not.toContain("mia@firma.test");
    expect((await client.callTool({ name: "mail_search", arguments: { folder: "mia@firma.test/INBOX" } })).isError).toBe(true);
  });

  it("legt ein gemeinsames Postfach an, das wie jedes Objekt vergeben wird", async () => {
    const added = await api("anna", "POST", `/api/admin/sources/${sourceId}/accounts/shared`, { login: "info@firma.test" });
    expect(added.status).toBe(200);
    objects = await objectsOf(sourceId);
    expect(objects["info@firma.test"]).toMatchObject({ owner_user_id: null, classification: "unclassified" });
    expect((await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["info@firma.test"]!.id], classification: "internal" })).status).toBe(200);
    expect((await grant(people.ben!.id, objects["info@firma.test"]!.id, "read")).status).toBe(200);
    const search = await client.callTool({ name: "mail_search", arguments: { folder: "info@firma.test/INBOX" } });
    expect(text(search)).toContain("Anfrage");
    // Geteilte Postfächer erscheinen im Quellen-Popup.
    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    expect((detail.json.objects as { name: string }[]).map((object) => object.name)).toContain("info@firma.test");
  });

  it("schreibt alles ins Log, ohne Inhalte, und die Kette ist unversehrt", async () => {
    const log = JSON.stringify(await listAudit(sql, {}));
    for (const secret of ["Hallo Max", "Vertraulich", "Nur für Mia", "master-geheim", "Beratung;120"]) expect(log).not.toContain(secret);
    const calls = await listAudit(sql, { category: "mcp", limit: 200 });
    // Suche nach dem Absender „max“: im Log nur Ordner und Anzahl, nicht der Suchbegriff.
    const searches = calls.filter((entry) => entry.details.tool === "mail_search");
    expect(searches.length).toBeGreaterThan(0);
    for (const search of searches) for (const key of Object.keys(search.details.params as object)) expect(["limit", "unread", "flagged"]).toContain(key);
    const moved = calls.find((entry) => entry.details.tool === "mail_move" && entry.details.outcome === "allowed");
    expect(moved?.details).toMatchObject({ object: "ben@firma.test/INBOX", refs: ["uid:2"], destination: "ben@firma.test/Projekte" });
    expect((await verifyAuditChain(sql)).ok).toBe(true);
  });
});

describe("M4: Mail mit App-Passwort pro Person", () => {
  let sourceId = "";

  it("richtet die Quelle ohne Master-User ein; zugeordnet wird erst mit dem eigenen App-Passwort", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/imap", {
      name: "Mail App-Passwort",
      host: "127.0.0.1",
      port: imap.port,
      security: "none",
      mode: "app_password",
      accessLevel: "read",
    });
    expect(created.status).toBe(200);
    sourceId = (created.json.source as { id: string }).id;
    expect(created.json.result).toMatchObject({ linked: 0 });

    const mine = await api("ben", "GET", "/api/my/accounts");
    expect((mine.json.accounts as { sourceId: string }[]).find((account) => account.sourceId === sourceId)).toMatchObject({
      mode: "app_password",
      login: null,
      suggestedLogin: "ben@firma.test",
      hasSecret: false,
    });

    const wrong = await api("ben", "PUT", `/api/my/accounts/${sourceId}`, { password: "falsch" });
    expect(wrong.status).toBe(400);
    expect(wrong.json.message).toContain("abgelehnt");
    const right = await api("ben", "PUT", `/api/my/accounts/${sourceId}`, { password: "ben-app-passwort" });
    expect(right.status).toBe(200);
    expect(right.json).toMatchObject({ ok: true, login: "ben@firma.test" });

    const objects = await objectsOf(sourceId);
    expect(objects["ben@firma.test"]).toMatchObject({ owner_user_id: people.ben!.id, classification: "unclassified" });
    expect(objects["mia@firma.test"]).toBeUndefined();
    expect(imap.logins.filter((login) => login.via === "password").map((login) => login.mailbox)).toContain("ben@firma.test");

    const accounts = (await api("anna", "GET", `/api/admin/sources/${sourceId}/accounts`)).json.accounts as { id: string; hasSecret: boolean; checkStatus: string }[];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ hasSecret: true, checkStatus: "ok" });
    const log = JSON.stringify(await listAudit(sql, {}));
    expect(log).not.toContain("ben-app-passwort");

    // Der Admin widerruft das App-Passwort; danach fehlt es (gelb), das Postfach bleibt zugeordnet.
    const revoked = await api("anna", "POST", `/api/admin/sources/${sourceId}/accounts/${accounts[0]!.id}/revoke-secret`);
    expect((revoked.json.accounts as { hasSecret: boolean }[])[0]).toMatchObject({ hasSecret: false });
    const synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    const health = (synced.json.source as { healthChecks: { id: string; status: string }[] }).healthChecks;
    expect(health.find((check) => check.id === "accounts")).toMatchObject({ status: "yellow" });
    // Die Objekte bleiben, auch wenn das Postfach gerade nicht erreichbar ist.
    expect((await objectsOf(sourceId))["ben@firma.test"]!.missing_since).toBeNull();
  });
});

describe("M4: Nextcloud", () => {
  let sourceId = "";
  let objects: Record<string, ObjectRow> = {};
  let client: Client;

  it("richtet Nextcloud ein und übernimmt eigene und geteilte Ordner als Baum, zunächst gesperrt, ohne KI-Ablage", async () => {
    const wrong = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: "falsch" });
    expect(wrong.status).toBe(400);
    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD, accessLevel: "draft" });
    expect(created.status).toBe(200);
    sourceId = (created.json.source as { id: string }).id;
    // Die KI-Ablage ist kein Sonderobjekt mehr: data-town legt sie nicht an.
    expect(cloud.state.files.has("KI-Ablage")).toBe(false);
    const health = (created.json.source as { healthChecks: { id: string }[] }).healthChecks;
    expect(health.find((check) => check.id === "ablage")).toBeUndefined();

    objects = await objectsOf(sourceId);
    expect(Object.keys(objects).sort()).toEqual(["Eigene Projekte", "Technik", "Vertrieb", "Vertrieb/Angebote", "Vertrieb/Personal"]);
    expect(objects["Eigene Projekte"]).toMatchObject({ kind: "folder", parent_id: null, classification: "unclassified" });
    // Öffentlicher Link: Hinweis für Admins, die Einstufung bleibt ⬜.
    const city = await api("anna", "GET", "/api/city");
    const folders = (city.json.sources as { objects: { name: string; publicNote: string | null }[] }[]).flatMap((source) => source.objects);
    expect(folders.find((folder) => folder.name === "Eigene Projekte")).toMatchObject({ publicNote: "Öffentlicher Link in der Nextcloud", classification: "unclassified" });
    expect(folders.find((folder) => folder.name === "Vertrieb")).toMatchObject({ publicNote: null });
    expect(objects["Vertrieb/Personal"]).toMatchObject({ parent_id: objects.Vertrieb!.id, classification_inherited: true });

    // ⚡ geht seit M4b auch bei Nextcloud, wartet aber auf eine zweite Person.
    const execute = await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" });
    expect(execute.json).toMatchObject({ pending: true });
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/access/discard`)).status).toBe(200);
  });

  it("vergibt ✏️ nur in Ordnern, in denen das Konto Dateien anlegen darf, und nur bis zur Grenze des Bereichs", async () => {
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects.Vertrieb!.id, objects["Eigene Projekte"]!.id], classification: "internal" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [objects["Vertrieb/Personal"]!.id], classification: "blocked" });
    // Geteilt und nur lesbar: kein Schreibziel.
    const shared = await grant(people.ben!.id, objects.Vertrieb!.id, "draft");
    expect(shared.status).toBe(400);
    expect(shared.json.message).toContain("in der Nextcloud nur lesbar");
    expect((await grant(people.ben!.id, objects.Vertrieb!.id, "read")).status).toBe(200);

    // Der Admin stellt den eigenen Ordner auf „nur lesen“: Mehr bekommt die Person dort nicht.
    expect((await api("anna", "PUT", `/api/admin/areas/${objects["Eigene Projekte"]!.id}`, { level: "read" })).status).toBe(200);
    const capped = await grant(people.ben!.id, objects["Eigene Projekte"]!.id, "draft");
    expect(capped.status).toBe(400);
    expect(capped.json.message).toContain("Bereich nur lesend");
    expect((await api("anna", "PUT", `/api/admin/areas/${objects["Eigene Projekte"]!.id}`, { level: "inherit" })).status).toBe(200);
    expect((await grant(people.ben!.id, objects["Eigene Projekte"]!.id, "draft")).status).toBe(200);

    const created = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude Cloud", template: "read_draft" });
    const mcpId = (created.json.mcp as { id: string }).id;
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
    expect(await toolNames(client)).toEqual(expect.arrayContaining(["nextcloud_list_files", "nextcloud_read_file", "nextcloud_search", "nextcloud_write_file"]));
  });

  it("liest freigegebene Ordner, aber nichts unter 🔴 und nichts Fremdes", async () => {
    const listing = text(await client.callTool({ name: "nextcloud_list_files", arguments: { path: "Vertrieb" } }));
    expect(listing).toContain("Vertrieb/Angebote/");
    expect(listing).not.toContain("Personal");

    const read = await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Vertrieb/Angebote/Angebot 2026.md" } });
    expect(text(read)).toContain("120 Euro pro Stunde");
    const image = await client.callTool({ name: "nextcloud_read_file", arguments: { path: "Vertrieb/Angebote/Logo.png" } });
    expect(text(image)).toContain("nicht als Text");

    const before = cloud.requests.length;
    for (const path of ["Vertrieb/Personal/Gehalt Angebot.txt", "Technik/Handbuch.txt"]) {
      const denied = await client.callTool({ name: "nextcloud_read_file", arguments: { path } });
      expect(denied.isError).toBe(true);
    }
    expect(cloud.requests.slice(before)).toEqual([]);

    const found = text(await client.callTool({ name: "nextcloud_search", arguments: { query: "Angebot" } }));
    expect(found).toContain("Angebot 2026.md");
    expect(found).not.toContain("Gehalt");

    // Im Log weder Suchbegriff noch Dateiname, aber die Kennung der gelesenen Datei.
    const calls = (await listAudit(sql, { category: "mcp", limit: 200 })).filter((entry) => String(entry.details.tool).startsWith("nextcloud_"));
    expect(calls.find((entry) => entry.details.tool === "nextcloud_search")?.details.params).toEqual({ limit: 30 });
    expect(JSON.stringify(calls)).not.toMatch(/Angebot 2026|Logo|Gehalt|Handbuch/);
    const fileId = cloud.state.files.get("Vertrieb/Angebote/Angebot 2026.md")!.fileId;
    expect(calls.some((entry) => JSON.stringify(entry.details.refs) === JSON.stringify([`fileid:${fileId}`]))).toBe(true);
  });

  it("legt neue Dateien nur in Ordnern mit ✏️ an und überschreibt nie", async () => {
    for (let round = 0; round < 2; round += 1) {
      const written = await client.callTool({
        name: "nextcloud_write_file",
        arguments: { folder: "Eigene Projekte", name: "Zusammenfassung.md", content: "# Notiz\nKurz zusammengefasst." },
      });
      expect(written.isError).toBeFalsy();
    }
    const first = cloud.state.files.get("Eigene Projekte/Zusammenfassung.md");
    const second = cloud.state.files.get("Eigene Projekte/Zusammenfassung (2).md");
    expect(first?.content?.toString("utf8")).toContain("Über Data Town erstellt für Ben Mitarbeiter · MCP Claude Cloud");
    expect(second).toBeDefined();

    // Nur 👁 auf Vertrieb, nichts auf Technik, 🔴 auf Personal: dort wird nichts geschrieben.
    const before = cloud.requests.length;
    for (const folder of ["Vertrieb", "Technik", "Vertrieb/Personal"]) {
      const denied = await client.callTool({ name: "nextcloud_write_file", arguments: { folder, name: "hack.md", content: "x" } });
      expect(denied.isError).toBe(true);
    }
    const escape = await client.callTool({ name: "nextcloud_write_file", arguments: { folder: "Eigene Projekte", name: "../Vertrieb/hack.md", content: "x" } });
    expect(escape.isError).toBe(true);
    expect(cloud.requests.slice(before).filter((request) => request.startsWith("PUT "))).toEqual([]);
    const puts = cloud.requests.filter((request) => request.startsWith("PUT "));
    expect(puts.every((request) => request.startsWith(`PUT /remote.php/dav/files/${NC_USER}/Eigene%20Projekte/`) || request.startsWith(`PUT /remote.php/dav/files/${NC_USER}/Eigene Projekte/`))).toBe(true);
    const [entry] = await listAudit(sql, { category: "mcp", limit: 1 });
    expect(JSON.stringify(entry)).not.toContain("Kurz zusammengefasst");
  });

  it("schaltet „Datei anlegen“ im Bereich einzeln ab: Werkzeug weg, Aufruf abgelehnt", async () => {
    const area = objects["Eigene Projekte"]!.id;
    expect((await api("anna", "PUT", `/api/admin/areas/${area}`, { level: "draft", disabledActions: ["files.create"] })).status).toBe(200);
    const names = await toolNames(client);
    expect(names).not.toContain("nextcloud_write_file");
    expect(names).toContain("nextcloud_read_file");
    // Auch wer das Werkzeug noch kennt, kommt nicht durch.
    const effective = await api("anna", "GET", "/api/admin/mcps");
    const mcp = (effective.json.mcps as { id: string; name: string }[]).find((entry) => entry.name === "Claude Cloud")!;
    const rights = await api("anna", "GET", `/api/mcps/${mcp.id}/effective`);
    expect((rights.json.tools as { name: string }[]).map((tool) => tool.name)).not.toContain("nextcloud_write_file");
    const [log] = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where action = 'area.limit_changed' order by id desc limit 1`;
    expect(log?.details).toMatchObject({ object: "Eigene Projekte", to: "draft", disabledActions: ["Datei anlegen"] });
    expect((await api("anna", "PUT", `/api/admin/areas/${area}`, { level: "inherit" })).status).toBe(200);
    expect(await toolNames(client)).toContain("nextcloud_write_file");
  });

  it("meldet rot, wenn das Konto Admin ist, aber nicht bei Schreibrecht unter „Nur lesen“", async () => {
    await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "read" });
    let synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    // Ohne https ist die Ampel gelb, rot darf sie trotz Schreibrecht auf eigenen und geteilten Ordnern nicht sein.
    expect(synced.json.source).toMatchObject({ healthStatus: "yellow" });
    let health = (synced.json.source as { healthChecks: { id: string; status: string; message?: string }[] }).healthChecks;
    expect(health.find((check) => check.id === "permissions")).toBeUndefined();
    expect(health.find((check) => check.id === "folders")?.message).toContain("1 eigene, 2 geteilt");

    cloud.state.groups = ["admin"];
    synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(synced.json.source).toMatchObject({ healthStatus: "red" });
    health = (synced.json.source as { healthChecks: { id: string; status: string }[] }).healthChecks;
    expect(health.find((check) => check.id === "admin")).toMatchObject({ status: "red" });
    cloud.state.groups = ["mitarbeitende"];
  });

  it("nimmt bei Anmeldung per E-Mail die Nutzer-ID, die Nextcloud meldet, für die Pfade", async () => {
    const before = cloud.requests.length;
    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud per E-Mail", url: cloud.url, user: NC_LOGIN_EMAIL, appPassword: NC_APP_PASSWORD, accessLevel: "read" });
    expect(created.status).toBe(200);
    const byMail = await objectsOf((created.json.source as { id: string }).id);
    expect(Object.keys(byMail)).toEqual(expect.arrayContaining(["Technik", "Vertrieb", "Vertrieb/Angebote"]));
    const dav = cloud.requests.slice(before).filter((request) => request.includes("/remote.php/dav/files/"));
    expect(dav.length).toBeGreaterThan(0);
    expect(dav.every((request) => request.includes(`/remote.php/dav/files/${NC_USER}/`))).toBe(true);
  });
});
