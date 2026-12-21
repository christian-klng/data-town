import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAudit, computeHash, listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { csvField } from "../src/audit/export.js";
import { ensureAuditPartitions, runRetention } from "../src/audit/retention.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { defaultMigrationsDir, migrate } from "../src/db/migrate.js";
import { processOutbox } from "../src/notify/outbox.js";
import { buildServer } from "../src/web/server.js";
import { clearMailpit, MAILPIT_SMTP_HOST, MAILPIT_SMTP_PORT, mailpitMessages } from "./mailpit.js";
import { migrationsDir, resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

/**
 * M6 „Mitbestimmung und Transparenz“ über echtes HTTP und echtes Postgres (KONZEPT.md, Abschnitt 10):
 * Log in Monatsabschnitten mit Löschfrist und prüfbarer Kette, Löschfrist mit Zustimmung eines Prüfers,
 * „Mein Protokoll“, Export als CSV und JSON, Prüfbericht, Mails an Prüfer und persönliche Ordner ohne Namen für Prüfer.
 */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let base = "";
let deps: ReturnType<typeof testDeps>;

type Role = "admin" | "pruefer" | "mitarbeiter";
const people: Record<string, { id: string; cookie: string; email: string }> = {};
const PASSWORD = "ein sicheres Passwort 123";
const GENESIS = "0".repeat(64);

async function person(key: string, role: Role, name: string): Promise<void> {
  const email = `${key}@firma.test`;
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${email}, ${name}, ${role}, ${await hashPassword(PASSWORD)}) returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}`, email };
}

async function call(who: string | null, method: string, urlPath: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base };
  if (who) headers.cookie = people[who]!.cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${urlPath}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // CSV
  }
  return { status: response.status, json, text, headers: response.headers };
}

const send = () => processOutbox({ sql, vault: deps.vault, logger: silentLogger });

/** Schreibt Einträge mit einem festen Zeitpunkt in die Kette, so wie appendAudit es täte (für alte Monate). */
async function appendAt(at: Date, action: string, details: Record<string, unknown> = {}): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(7412002)`;
    await tx`select audit_log_ensure_month(${at})`;
    const [last] = await tx<{ hash: string }[]>`select hash from audit_log order by id desc limit 1`;
    const prevHash = last?.hash ?? GENESIS;
    const record = { at: at.toISOString(), category: "system", action, actorUserId: null, actorLabel: "Test", targetType: null, targetId: null, details };
    const hash = computeHash(prevHash, record);
    await tx`
      insert into audit_log (at, category, action, actor_user_id, actor_label, target_type, target_id, details, prev_hash, hash)
      values (${at}, 'system', ${action}, null, 'Test', null, null, ${tx.json(details as never)}, ${prevHash}, ${hash})`;
  });
}

beforeAll(async () => {
  await clearMailpit();
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  // Zuerst gibt es nur eine Admin, dazu eine Prüferin.
  await person("anna", "admin", "Anna Admin");
  await person("paula", "pruefer", "Paula Prüferin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
  await person("mia", "mitarbeiter", "Mia Mitarbeiterin");
  const email = await call("anna", "PUT", "/api/admin/notifications/email", {
    host: MAILPIT_SMTP_HOST,
    port: MAILPIT_SMTP_PORT,
    security: "none",
    fromAddress: "data-town@firma.test",
  });
  expect(email.status).toBe(200);
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("M6: Log in Monatsabschnitten", () => {
  it("legt die Abschnitte für diesen und die nächsten zwei Monate an", async () => {
    await ensureAuditPartitions(sql, new Date("2027-11-15T12:00:00Z"));
    const names = (
      await sql<{ name: string }[]>`
        select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_log'::regclass`
    ).map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining(["audit_log_2027_11", "audit_log_2027_12", "audit_log_2028_01"]));
  });
});

describe("M6: Mails an Prüfer", () => {
  it("die einzige Admin legt den eigenen MCP an: wartet auf die Prüferin, sie bekommt eine Mail", async () => {
    await clearMailpit();
    const created = await call("anna", "POST", "/api/admin/mcps", { userId: people.anna!.id, name: "Claude von Anna" });
    expect(created.json.mcp).toMatchObject({ status: "pending" });
    await send();
    const mails = await mailpitMessages();
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: ["paula@firma.test"], subject: "[Data Town] Wartet auf Ihre Freigabe" });
    expect(mails[0]!.text).toContain("Claude von Anna");
    expect(mails[0]!.text).toContain(`${base}/?person=${people.anna!.id}`);
    const [note] = await listAudit(sql, { category: "system", limit: 1 });
    expect(note).toMatchObject({ action: "reviewers.notified", details: { kind: "waiting", occasion: "mcp.created", recipients: 1 } });
  });

  it("die einzige Admin erweitert die eigenen Rechte: Mail „Freigabe ohne zweite Person“ ohne Objektnamen", async () => {
    await clearMailpit();
    const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, health_status) values ('imap', 'Mail', 'green') returning id`;
    const [shared] = await sql<{ id: string }[]>`
      insert into source_objects (source_id, external_id, kind, name, classification)
      values (${source!.id}, 'mbx:geheim-kunden', 'mailbox', 'geheim-kunden@firma.test', 'internal') returning id`;
    const granted = await call("anna", "PUT", "/api/admin/grants", { userId: people.anna!.id, objectId: shared!.id, level: "read" });
    expect(granted.status).toBe(200);
    await send();
    const mails = await mailpitMessages();
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: ["paula@firma.test"], subject: "[Data Town] Freigabe ohne zweite Person" });
    expect(mails[0]!.text).toContain("Mail");
    expect(mails[0]!.text).not.toContain("geheim-kunden");
  });

  it("gibt es einen zweiten Admin, bekommen Prüfer keine Mail", async () => {
    await person("otto", "admin", "Otto Admin");
    await clearMailpit();
    const created = await call("otto", "POST", "/api/admin/mcps", { userId: people.otto!.id, name: "Claude von Otto" });
    expect(created.json.mcp).toMatchObject({ status: "pending" });
    await send();
    expect(await mailpitMessages()).toHaveLength(0);
  });
});

describe("M6: Löschfrist", () => {
  it("Standard 90 Tage; eine Änderung wartet auf die Prüferin, die eine Mail bekommt", async () => {
    const view = await call("paula", "GET", "/api/retention");
    expect(view.json).toMatchObject({ retention: { days: 90, pending: null, withoutReviewer: false }, reviewers: 1, minDays: 31, maxDays: 730 });
    expect((await call("ben", "GET", "/api/retention")).status).toBe(403);
    expect((await call("anna", "PUT", "/api/admin/retention", { days: 30 })).status).toBe(400);
    expect((await call("paula", "PUT", "/api/admin/retention", { days: 60 })).status).toBe(403);

    await clearMailpit();
    const proposed = await call("anna", "PUT", "/api/admin/retention", { days: 180, reason: "laut Betriebsvereinbarung vom 1.12." });
    expect(proposed.json).toMatchObject({ pending: true, retention: { days: 90, pending: { days: 180, byLabel: "Anna Admin" } } });
    await send();
    const mails = await mailpitMessages();
    expect(mails.map((mail) => mail.to[0])).toEqual(["paula@firma.test"]);
    expect(mails[0]!.text).toContain("von 90 auf 180 Tage");
  });

  it("Admins stimmen nicht zu, die Prüferin schon; alles steht im Protokoll", async () => {
    expect((await call("otto", "POST", "/api/admin/retention/approve")).status).toBe(403);
    const approved = await call("paula", "POST", "/api/admin/retention/approve");
    expect(approved.json.retention).toMatchObject({ days: 180, pending: null, approvedByLabel: "Paula Prüferin", updatedByLabel: "Anna Admin" });
    const entries = await listAudit(sql, { category: "admin", limit: 5 });
    expect(entries.map((entry) => entry.action)).toEqual(expect.arrayContaining(["retention.requested", "retention.approved"]));
  });

  it("die Prüferin kann ablehnen; ohne Prüfer gilt die Änderung sofort und ist markiert", async () => {
    await call("anna", "PUT", "/api/admin/retention", { days: 120 });
    const discarded = await call("paula", "POST", "/api/admin/retention/discard");
    expect(discarded.json.retention).toMatchObject({ days: 180, pending: null });

    await sql`update users set active = false where id = ${people.paula!.id}`;
    const changed = await call("anna", "PUT", "/api/admin/retention", { days: 90 });
    expect(changed.json).toMatchObject({ pending: false, retention: { days: 90, withoutReviewer: true } });
    await sql`update users set active = true where id = ${people.paula!.id}`;
    const [entry] = await listAudit(sql, { category: "admin", limit: 1 });
    expect(entry).toMatchObject({ action: "retention.changed", details: { from: 180, to: 90, withoutReviewer: true } });
  });

  it("löscht ganze Monate nach der Frist, mit Vermerk; die Prüfkette bleibt prüfbar", async () => {
    // Eigene, frische Kette: zwei alte Monate, dann Einträge von heute.
    await resetDatabase(sql);
    await migrate(sql);
    await appendAt(new Date("2025-01-10T08:00:00Z"), "alt.januar", { n: 1 });
    await appendAt(new Date("2025-01-20T08:00:00Z"), "alt.januar", { n: 2 });
    await appendAt(new Date("2025-03-05T08:00:00Z"), "alt.maerz", { n: 3 });
    await appendAudit(sql, { category: "admin", action: "heute", actorLabel: "x" });
    const [task] = await sql<{ id: string }[]>`
      insert into tasks (rule, subject_type, subject_id, title, status, done_at, done_note, created_at)
      values ('failed_logins', 'user', gen_random_uuid(), 'alt', 'done', '2025-02-01', 'erledigt', '2025-01-30') returning id`;
    await sql`
      insert into tasks (rule, subject_type, subject_id, title, created_at)
      values ('failed_logins', 'user', gen_random_uuid(), 'offen und alt', '2025-01-30')`;
    await sql`
      insert into alarms (rule, subject_type, subject_id, subject_label, triggered_at)
      values ('failed_logins', 'user', gen_random_uuid(), 'x', '2025-01-30')`;
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true, checked: 4, since: null });

    // Vor Ablauf der Frist verweigert die Datenbank-Funktion das Löschen.
    const thisMonth = new Date().toISOString().slice(0, 7);
    await expect(sql`select audit_log_drop_month(${thisMonth})`).rejects.toThrow(/noch nicht abgelaufen/);
    // Ohne Vermerk ebenso.
    await expect(sql`select audit_log_drop_month('2025-01')`).rejects.toThrow(/Vermerk/);

    const result = await runRetention({ sql });
    expect(result).toMatchObject({ deletedMonths: ["2025-01", "2025-03"], deletedEntries: 3, deletedTasks: 1, deletedAlarms: 1 });
    const left = await sql<{ title: string }[]>`select title from tasks`;
    expect(left.map((row) => row.title)).toEqual(["offen und alt"]);
    expect(await sql`select 1 from tasks where id = ${task!.id}`).toHaveLength(0);

    const check = await verifyAuditChain(sql);
    expect(check).toMatchObject({ ok: true, checked: 3, deletedThrough: "2025-03" });
    expect(check.since).not.toBeNull();
    const notes = (await listAudit(sql, { category: "system" })).filter((entry) => entry.action === "audit.month_deleted");
    expect(notes.map((entry) => entry.details)).toEqual([
      expect.objectContaining({ month: "2025-03", entries: 1, retentionDays: 90 }),
      expect.objectContaining({ month: "2025-01", entries: 2, retentionDays: 90 }),
    ]);
    // Ein zweiter Lauf löscht nichts mehr.
    expect(await runRetention({ sql })).toMatchObject({ deletedMonths: [] });
  });

  it("löscht verschwundene Bereiche erst nach der Frist, mit Rechten und Grenzen darauf", async () => {
    await resetDatabase(sql);
    await migrate(sql);
    await person("ben", "mitarbeiter", "Ben Mitarbeiter");
    const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, health_status) values ('nextcloud', 'Cloud', 'green') returning id`;
    const ids: Record<string, string> = {};
    const add = async (name: string, missingDays: number | null, parent?: string) => {
      const [row] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name, classification, parent_id, missing_since)
        values (${source!.id}, ${name}, 'folder', ${name}, 'blocked', ${parent ? ids[parent]! : null},
          ${missingDays === null ? null : new Date(Date.now() - missingDays * 86_400_000)}) returning id`;
      ids[name] = row!.id;
    };
    await add("da", null);
    await add("kurz weg", 89);
    await add("lange weg", 91);
    await add("lange weg/unter", 91, "lange weg");
    // Ein Unterordner, der noch gebraucht wird, hält seinen Elternordner.
    await add("halter", 91);
    await add("halter/da", null, "halter");
    await add("halter/weg", 91, "halter");
    for (const name of ["da", "lange weg"]) {
      await sql`insert into user_object_grants (user_id, object_id) values (${people.ben!.id}, ${ids[name]!})`;
      await sql`insert into area_limits (object_id, max_level) values (${ids[name]!}, 'read')`;
    }
    const levels = { [ids.da!]: "read", [ids["lange weg/unter"]!]: "none" };
    const pending = { template: "read_only", customActions: [], sourceIds: null, objectLevels: levels };
    await sql`
      insert into mcps (user_id, name, template, status, object_levels, pending_change)
      values (${people.ben!.id}, 'Claude', 'read_only', 'active', ${sql.json(levels)}, ${sql.json(pending)})`;

    expect(await runRetention({ sql })).toMatchObject({ deletedObjects: 3 });
    const left = await sql<{ name: string }[]>`select name from source_objects order by name`;
    expect(left.map((row) => row.name).sort()).toEqual(["da", "halter", "halter/da", "kurz weg"]);
    expect((await sql<{ object_id: string }[]>`select object_id from user_object_grants`).map((row) => row.object_id)).toEqual([ids.da]);
    expect((await sql<{ object_id: string }[]>`select object_id from area_limits`).map((row) => row.object_id)).toEqual([ids.da]);
    const [mcp] = await sql<{ object_levels: unknown; pending_change: unknown }[]>`select object_levels, pending_change from mcps`;
    expect(mcp).toEqual({ object_levels: { [ids.da!]: "read" }, pending_change: { ...pending, objectLevels: { [ids.da!]: "read" } } });
    expect(await runRetention({ sql })).toMatchObject({ deletedObjects: 0 });
  });

  it("ein Monat, der ohne Vermerk fehlt, fällt als Lücke auf", async () => {
    await resetDatabase(sql);
    await migrate(sql);
    await appendAt(new Date("2025-05-10T08:00:00Z"), "alt", {});
    await appendAudit(sql, { category: "admin", action: "heute", actorLabel: "x" });
    expect((await verifyAuditChain(sql)).ok).toBe(true);
    // Jemand umgeht die Funktion und entfernt den Abschnitt direkt.
    await sql`drop table audit_log_2025_05`;
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: false });
  });
});

describe("M6: Mein Protokoll, Export, Prüfbericht", () => {
  let benMcp = "";
  let miaMcp = "";
  let sourceId = "";
  let benMailbox = "";
  let privatFolder = "";

  beforeAll(async () => {
    await resetDatabase(sql);
    await migrate(sql);
    await sql`update setup_state set completed_at = now()`;
    for (const key of Object.keys(people)) delete people[key];
    await person("anna", "admin", "Anna Admin");
    await person("otto", "admin", "Otto Admin");
    await person("paula", "pruefer", "Paula Prüferin");
    await person("ben", "mitarbeiter", "Ben Mitarbeiter");
    await person("mia", "mitarbeiter", "Mia Mitarbeiterin");

    const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, health_status) values ('imap', 'Mail', 'green') returning id`;
    sourceId = source!.id;
    const [mailbox] = await sql<{ id: string }[]>`
      insert into source_objects (source_id, external_id, kind, name, classification, owner_user_id)
      values (${sourceId}, 'mbx:ben', 'mailbox', 'ben@firma.test', 'personal', ${people.ben!.id}) returning id`;
    benMailbox = mailbox!.id;
    const [privat] = await sql<{ id: string }[]>`
      insert into source_objects (source_id, external_id, kind, name, classification, owner_user_id, parent_id)
      values (${sourceId}, 'mbx:ben/Privat', 'folder', 'Privat-Arztbriefe', 'blocked', ${people.ben!.id}, ${benMailbox}) returning id`;
    privatFolder = privat!.id;
    await sql`
      insert into source_objects (source_id, external_id, kind, name, classification, classification_inherited, owner_user_id, parent_id)
      values (${sourceId}, 'mbx:ben/INBOX', 'folder', 'INBOX', 'personal', true, ${people.ben!.id}, ${benMailbox})`;
    await sql`
      insert into source_objects (source_id, external_id, kind, name, classification)
      values (${sourceId}, 'mbx:info', 'mailbox', 'info@firma.test', 'internal')`;

    expect((await call("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: benMailbox, level: "read" })).status).toBe(200);
    benMcp = ((await call("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben" })).json.mcp as { id: string }).id;
    miaMcp = ((await call("anna", "POST", "/api/admin/mcps", { userId: people.mia!.id, name: "Claude von Mia" })).json.mcp as { id: string }).id;
    const toolCall = (user: string, mcp: string, params: Record<string, unknown>) =>
      appendAudit(sql, {
        category: "mcp",
        action: "mcp.tool_call",
        actorUserId: people[user]!.id,
        actorLabel: user,
        targetType: "mcp",
        targetId: mcp,
        details: { mcp: "x", client: "Claude", tool: "mail_search", action: "mail.search", level: "read", params, outcome: "allowed", results: 3, object: "ben@firma.test" },
      });
    await toolCall("ben", benMcp, { query: "=HYPERLINK(\"x\")" });
    await toolCall("mia", miaMcp, { query: "Gehalt Mia" });
    await appendAudit(sql, { category: "login", action: "login.success", actorUserId: people.ben!.id, actorLabel: "Ben", details: { role: "mitarbeiter", mfa: false } });
    await appendAudit(sql, { category: "login", action: "login.success", actorUserId: people.mia!.id, actorLabel: "Mia", details: { role: "mitarbeiter", mfa: false } });
    // Globaler Not-Aus betrifft alle.
    await call("anna", "POST", "/api/admin/emergency", { scope: "global", reason: "Übung" });
    const [stop] = await sql<{ id: string }[]>`select id from emergency_stops where ended_at is null`;
    await call("anna", "POST", `/api/admin/emergency/${stop!.id}/end`, { reason: "Übung vorbei" });
  });

  it("Ben sieht alles, was ihn betrifft, aber nichts von Mia", async () => {
    const result = await call("ben", "GET", "/api/my/audit?limit=200");
    expect(result.status).toBe(200);
    const entries = result.json.entries as { action: string; actorUserId: string | null; details: Record<string, unknown> }[];
    const actions = entries.map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["grant.changed", "mcp.created", "mcp.tool_call", "login.success", "emergency.started", "emergency.ended"]));
    // Der eigene Aufruf vollständig, mit Parametern.
    expect(entries.find((entry) => entry.action === "mcp.tool_call")!.details.params).toEqual({ query: "=HYPERLINK(\"x\")" });
    // Der Admin steht mit Namen da.
    expect(JSON.stringify(entries)).toContain("Anna Admin");
    // Nichts von Mia.
    expect(JSON.stringify(entries)).not.toContain("Gehalt Mia");
    expect(entries.every((entry) => entry.actorUserId !== people.mia!.id)).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("Claude von Mia");
    expect(result.json.retentionDays).toBe(90);
    expect(result.json.mcps).toEqual([{ id: benMcp, name: "Claude von Ben" }]);
  });

  it("im eigenen Protokoll der Admin stehen keine Aufrufe von MCPs, die sie für andere angelegt hat", async () => {
    const entries = (await call("anna", "GET", "/api/my/audit?limit=200")).json.entries as { action: string; details: Record<string, unknown> }[];
    expect(entries.map((entry) => entry.action)).toContain("mcp.created");
    expect(entries.some((entry) => entry.action === "mcp.tool_call")).toBe(false);
    const asReviewer = (await call("paula", "GET", "/api/my/audit?limit=200")).json.entries as { action: string }[];
    expect(asReviewer.some((entry) => entry.action === "mcp.tool_call")).toBe(false);
  });

  it("filtert nach Art und MCP; ein fremder MCP filtert nichts frei", async () => {
    const logins = (await call("ben", "GET", "/api/my/audit?kind=login")).json.entries as { action: string }[];
    expect(new Set(logins.map((entry) => entry.action))).toEqual(new Set(["login.success"]));
    const byMcp = (await call("ben", "GET", `/api/my/audit?mcp=${benMcp}`)).json.entries as { targetId: string }[];
    expect(byMcp.length).toBeGreaterThan(0);
    expect(byMcp.every((entry) => entry.targetId === benMcp)).toBe(true);
    const foreign = (await call("ben", "GET", `/api/my/audit?mcp=${miaMcp}`)).json.entries as { targetId: string | null }[];
    expect(foreign.some((entry) => entry.targetId === miaMcp)).toBe(false);
  });

  it("ein gelöschter MCP bleibt im eigenen Protokoll", async () => {
    const extra = ((await call("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Wegwerf-MCP" })).json.mcp as { id: string }).id;
    expect((await call("anna", "DELETE", `/api/admin/mcps/${extra}`)).status).toBe(200);
    const entries = (await call("ben", "GET", "/api/my/audit?limit=200")).json.entries as { action: string; targetId: string }[];
    expect(entries.filter((entry) => entry.targetId === extra).map((entry) => entry.action)).toEqual(expect.arrayContaining(["mcp.created", "mcp.deleted"]));
  });

  it("exportiert das eigene Protokoll als CSV: BOM, Semikolon, lesbare Texte, Formeln entschärft, im Log vermerkt", async () => {
    const result = await call("ben", "GET", "/api/my/audit/export?format=csv");
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toContain("text/csv");
    expect(result.headers.get("content-disposition")).toMatch(/attachment; filename="mein-protokoll-\d{4}-\d{2}-\d{2}\.csv"/);
    const lines = result.text.trim().split("\r\n");
    expect(lines[0]).toBe("Zeit (Europe/Berlin);Art;Person;MCP;Vorgang;Objekt;Ergebnis bzw. Grund;Details");
    expect(result.text).toContain("Werkzeug-Aufruf");
    expect(result.text).toContain("Recht geändert");
    expect(result.text).not.toContain("Gehalt Mia");
    expect(result.text).not.toMatch(/;=HYPERLINK/);
    expect(csvField("=1+1")).toBe("'=1+1");
    expect(csvField('a;"b"')).toBe('"a;""b"""');
    const [note] = await listAudit(sql, { subjectId: people.ben!.id, limit: 1 });
    expect(note).toMatchObject({ action: "audit.exported", actorUserId: people.ben!.id, details: { scope: "own", format: "csv", entries: lines.length - 1 } });
    // fetch entfernt das BOM beim Dekodieren: die rohen Bytes prüfen.
    const raw = new Uint8Array(await (await fetch(`${base}/api/my/audit/export?format=csv`, { headers: { cookie: people.ben!.cookie } })).arrayBuffer());
    expect([...raw.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("exportiert das Protokoll als JSON mit Prüfwerten, die sich außerhalb nachrechnen lassen", async () => {
    expect((await call("ben", "GET", "/api/audit/export?format=json")).status).toBe(403);
    const result = await call("paula", "GET", "/api/audit/export?format=json");
    expect(result.status).toBe(200);
    const body = result.json as { entries: number; scope: string; log: { at: string; category: string; action: string; actorUserId: string | null; actorLabel: string; targetType: string | null; targetId: string | null; details: Record<string, unknown>; prevHash: string; hash: string }[] };
    expect(body.scope).toBe("all");
    expect(body.log).toHaveLength(body.entries);
    let prev = GENESIS;
    for (const entry of body.log) {
      expect(entry.prevHash).toBe(prev);
      const { prevHash: _p, hash, ...rest } = entry as typeof entry & { id?: number };
      const { id: _id, ...record } = rest as typeof rest & { id?: number };
      expect(computeHash(prev, record)).toBe(hash);
      prev = hash;
    }
    expect(JSON.stringify(body.log)).toContain("Gehalt Mia");
  });

  it("Prüfbericht: nur Prüfer und Admins; Rechte als Anteil, MCPs, Regeln, besondere Vorgänge", async () => {
    expect((await call("ben", "GET", "/api/report")).status).toBe(403);
    const result = await call("paula", "GET", "/api/report");
    expect(result.status).toBe(200);
    const report = result.json as {
      chain: { ok: boolean };
      retention: { days: number };
      sources: { name: string; counts: Record<string, number>; personalMailboxes: number }[];
      rights: { name: string; sources: { total: number; read: number }[] }[];
      mcps: { name: string; template: string; status: string }[];
      rules: { blocking: { label: string; value: string }[]; alarms: unknown[] };
      events: { action: string }[];
    };
    expect(report.chain.ok).toBe(true);
    expect(report.retention.days).toBe(90);
    expect(report.sources).toEqual([expect.objectContaining({ name: "Mail", personalMailboxes: 1 })]);
    const ben = report.rights.find((row) => row.name === "Ben Mitarbeiter")!;
    // Ben darf lesen: Postfach mit INBOX (geerbt); vergebbar sind sein Postfach, INBOX und info@ (nicht Privat 🔴).
    expect(ben.sources[0]).toMatchObject({ total: 3, read: 2 });
    const mia = report.rights.find((row) => row.name === "Mia Mitarbeiterin")!;
    expect(mia.sources[0]).toMatchObject({ total: 1, read: 0 });
    expect(report.mcps.map((mcp) => mcp.name)).toEqual(expect.arrayContaining(["Claude von Ben", "Claude von Mia"]));
    expect(report.rules.alarms).toHaveLength(4);
    expect(report.rules.blocking.map((rule) => rule.label)).toContain("Löschfrist des Protokolls");
    expect(report.events.map((event) => event.action)).toEqual(expect.arrayContaining(["emergency.started", "emergency.ended"]));
    expect(JSON.stringify(report)).not.toContain("Privat-Arztbriefe");
  });

  it("Prüfer bekommen keine Namen von Ordnern in persönlichen Postfächern, Admins schon", async () => {
    const asReviewer = await call("paula", "GET", "/api/city");
    expect(JSON.stringify(asReviewer.json)).not.toContain("Privat-Arztbriefe");
    const objects = (asReviewer.json.sources as { objects: { id: string; personalSummary?: unknown }[] }[])[0]!.objects;
    expect(objects.find((object) => object.id === benMailbox)!.personalSummary).toEqual({ folders: 2, exceptions: 1, blocked: 1 });
    expect(objects.some((object) => object.id === privatFolder)).toBe(false);

    const effective = await call("paula", "GET", `/api/mcps/${benMcp}/effective`);
    expect(JSON.stringify(effective.json)).not.toContain("Privat-Arztbriefe");
    expect(JSON.stringify(effective.json)).not.toContain("INBOX");
    expect(effective.json.hiddenPersonalFolders).toBe(2);

    const asAdmin = await call("anna", "GET", "/api/city");
    expect(JSON.stringify(asAdmin.json)).toContain("Privat-Arztbriefe");
    expect((await call("anna", "GET", `/api/mcps/${benMcp}/effective`)).json.hiddenPersonalFolders).toBe(0);
    // Ben selbst sieht sein Postfach weiterhin.
    expect(JSON.stringify((await call("ben", "GET", `/api/mcps/${benMcp}/effective`)).json)).toContain("INBOX");
  });
});

// Zuletzt, weil es die Test-Datenbank neu aufsetzt.
describe("M6: Update eines bestehenden Logs", () => {
  it("übernimmt ein bestehendes Log beim Update unverändert, die Prüfkette läuft weiter", async () => {
    const other = testDb();
    try {
      await resetDatabase(other);
      // Stand 0.6.0: Migrationen bis 0008, Einträge in der alten Tabelle.
      const files = (await readdir(defaultMigrationsDir)).filter((file) => file < "0009");
      const dir = await migrationsDir(
        Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(path.join(defaultMigrationsDir, file), "utf8")] as const))),
      );
      await migrate(other, { dir });
      let prev = GENESIS;
      for (const [i, at] of ["2026-10-05T10:00:00Z", "2026-11-20T10:00:00Z", "2026-12-01T10:00:00Z"].entries()) {
        const record = { at: new Date(at).toISOString(), category: "admin", action: "test", actorUserId: null, actorLabel: `t${i}`, targetType: null, targetId: null, details: { i } };
        const hash = computeHash(prev, record);
        await other`
          insert into audit_log (at, category, action, actor_label, details, prev_hash, hash)
          values (${at}, 'admin', 'test', ${`t${i}`}, ${other.json({ i })}, ${prev}, ${hash})`;
        prev = hash;
      }
      await migrate(other);
      const partitions = await other<{ name: string }[]>`
        select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
        where i.inhparent = 'audit_log'::regclass order by 1`;
      expect(partitions.map((p) => p.name)).toEqual(expect.arrayContaining(["audit_log_2026_10", "audit_log_2026_11", "audit_log_2026_12"]));
      expect(await verifyAuditChain(other)).toMatchObject({ ok: true, checked: 3 });
      // Neue Einträge schließen an, die Nummern laufen weiter.
      await appendAudit(other, { category: "admin", action: "nach-update", actorLabel: "x" });
      expect(await verifyAuditChain(other)).toMatchObject({ ok: true, checked: 4 });
      const [latest] = await listAudit(other, { limit: 1 });
      expect(latest!.id).toBe(4);
      await expect(other`delete from audit_log_2026_10`).rejects.toThrow(/nur erweiterbar/);
      await expect(other`truncate audit_log_2026_11`).rejects.toThrow(/nur erweiterbar/);
    } finally {
      await other.end();
    }
  });
});
