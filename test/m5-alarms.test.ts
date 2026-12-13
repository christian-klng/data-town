import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendAudit, listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { evaluateAlarms } from "../src/alarms/evaluate.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { processOutbox } from "../src/notify/outbox.js";
import { buildServer } from "../src/web/server.js";
import { FAKE_SMS_KEY, fetchViaSms, startFakeSms, type FakeSms } from "./fake-sms.js";
import { clearMailpit, MAILPIT_SMTP_HOST, MAILPIT_SMTP_PORT, mailpitMessages } from "./mailpit.js";
import { connectMcp, type MemoryProvider } from "./mcp-client.js";
import { resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

/**
 * M5 „Regeln und Benachrichtigungen“ über echtes HTTP, echtes Postgres, den Test-Mailserver Mailpit und einen
 * nachgebauten SMS-Anbieter: Eine Alarmregel löst aus, eine Mail geht raus, der MCP wird gesperrt und es entsteht
 * eine Aufgabe. Dazu Test-Mail, SMS mit Rückfall auf E-Mail und Kostenbremse, Entwarnung, Abweichungen pro MCP.
 */

const sql = testDb();
let sms: FakeSms;
let app: ReturnType<typeof buildServer>;
let base = "";
let deps: ReturnType<typeof testDeps> & { fetch: typeof fetch };

type Role = "admin" | "pruefer" | "mitarbeiter";
const people: Record<string, { id: string; cookie: string; email: string }> = {};
const PASSWORD = "ein sicheres Passwort 123";

async function person(key: string, role: Role, name: string): Promise<void> {
  const email = `${key}@firma.test`;
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${email}, ${name}, ${role}, ${await hashPassword(PASSWORD)}) returning id`;
  const token = await createSession(sql, { userId: row!.id, mfa: true, hours: 1 });
  people[key] = { id: row!.id, cookie: `dt_session=${token}`, email };
}

async function api(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base };
  if (who) headers.cookie = people[who]!.cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, json };
}

const evaluate = () => evaluateAlarms({ sql, vault: deps.vault, logger: silentLogger, publicUrl: base });
const send = () => processOutbox({ sql, vault: deps.vault, logger: silentLogger, fetch: deps.fetch });

async function failLogins(email: string, times: number) {
  for (let i = 0; i < times; i++) {
    const result = await api(null, "POST", "/api/auth/login", { email, password: "falsch falsch falsch" });
    expect(result.status).toBe(401);
  }
}

/** Ein MCP-Aufruf im Log, so wie der MCP-Endpunkt ihn schreibt. */
async function logToolCall(userKey: string, mcpId: string, extra: Record<string, unknown>) {
  await appendAudit(sql, {
    category: "mcp",
    action: "mcp.tool_call",
    actorUserId: people[userKey]!.id,
    actorLabel: userKey,
    targetType: "mcp",
    targetId: mcpId,
    details: { mcp: "test", tool: "mail_read", action: "mail.read", level: "read", outcome: "allowed", results: 1, ...extra },
  });
}

async function createMcp(userKey: string, name: string): Promise<string> {
  const created = await api("anna", "POST", "/api/admin/mcps", { userId: people[userKey]!.id, name });
  expect(created.json.mcp).toMatchObject({ status: "active" });
  return (created.json.mcp as { id: string }).id;
}

const mailsTo = (messages: Awaited<ReturnType<typeof mailpitMessages>>, address: string) =>
  messages.filter((message) => message.to.includes(address));

beforeAll(async () => {
  sms = await startFakeSms();
  await clearMailpit();
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  deps = { ...testDeps(sql), fetch: fetchViaSms(sms) };
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("otto", "admin", "Otto Admin");
  await person("paula", "pruefer", "Paula Prüferin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
  await person("mia", "mitarbeiter", "Mia Mitarbeiterin");
});

afterAll(async () => {
  await app.close();
  await sms.close();
  await sql.end();
});

describe("M5: Alarmregeln, Benachrichtigungen und Aufgaben", () => {
  it("bringt die Standardwerte aus dem Konzept mit, alle Regeln eingeschaltet", async () => {
    const result = await api("paula", "GET", "/api/admin/alarm-rules");
    expect(result.status).toBe(200);
    const rules = result.json.rules as { rule: string; enabled: boolean; threshold: number | null; minimum: number | null; windowMinutes: number; actions: string[] }[];
    expect(rules.map((rule) => [rule.rule, rule.enabled, rule.threshold, rule.minimum, rule.windowMinutes, rule.actions])).toEqual([
      ["unusual_queries", true, 5, 100, 60, ["email"]],
      ["personal_queries", true, 100, null, 60, ["email", "task"]],
      ["failed_logins", true, 5, null, 15, ["email", "lock"]],
      ["source_red", true, null, null, 60, ["email", "sms"]],
    ]);
    // Prüfer lesen, ändern aber nichts.
    expect((await api("paula", "PUT", "/api/admin/alarm-rules/failed_logins", { enabled: false, actions: ["email"] })).status).toBe(403);
  });

  it("löst ohne E-Mail-Versand trotzdem aus: Sperre, Aufgabe, Log mit „nicht gesendet“", async () => {
    const mcpId = await createMcp("mia", "Claude von Mia");
    await failLogins(people.mia!.email, 5);
    expect(await evaluate()).toMatchObject({ alarms: 1 });
    expect((await api("anna", "GET", `/api/admin/mcps`)).json.mcps).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: mcpId, status: "disabled", autoDisabled: expect.objectContaining({ rule: "failed_logins" }) })]),
    );
    const [alarm] = await listAudit(sql, { category: "system", limit: 1 });
    expect(alarm).toMatchObject({ action: "alarm.triggered" });
    expect(alarm!.details.actions).toMatchObject({
      email: { status: "not_configured", message: "nicht gesendet: kein E-Mail-Versand eingerichtet" },
      lock: { mcps: ["Claude von Mia"] },
    });
    const tasks = (await api("anna", "GET", "/api/admin/tasks")).json.tasks as { rule: string; subjectId: string }[];
    expect(tasks).toEqual([expect.objectContaining({ rule: "failed_logins", subjectId: people.mia!.id })]);
  });

  it("richtet den E-Mail-Versand nur nach erfolgreicher Prüfung ein; Prüfer sehen nur, ob er eingerichtet ist", async () => {
    const broken = await api("anna", "PUT", "/api/admin/notifications/email", {
      host: "127.0.0.1",
      port: 1,
      security: "none",
      fromAddress: "data-town@firma.test",
    });
    expect(broken.status).toBe(400);
    expect(broken.json.message).toContain("Nicht gespeichert");

    const saved = await api("anna", "PUT", "/api/admin/notifications/email", {
      host: MAILPIT_SMTP_HOST,
      port: MAILPIT_SMTP_PORT,
      security: "none",
      user: "data-town",
      password: "geheimes-smtp-passwort",
      fromAddress: "data-town@firma.test",
      fromName: "Data Town",
    });
    expect(saved.status).toBe(200);
    expect(saved.json.notifications).toMatchObject({ email: { configured: true, hasPassword: true, user: "data-town" } });
    expect(JSON.stringify(saved.json)).not.toContain("geheimes-smtp-passwort");
    const [stored] = await sql<{ smtp_password_enc: string }[]>`select smtp_password_enc from notification_settings`;
    expect(stored!.smtp_password_enc).toMatch(/^v1:/);

    const asPruefer = await api("paula", "GET", "/api/admin/notifications");
    expect(asPruefer.json.notifications).toEqual({ email: { configured: true }, sms: { configured: false }, collectAddress: null });
  });

  it("schickt eine Test-Mail an die eigene Adresse des Admins", async () => {
    await clearMailpit();
    const result = await api("anna", "POST", "/api/admin/notifications/email/test");
    expect(result.json).toMatchObject({ ok: true, to: "anna@firma.test" });
    const messages = await mailpitMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ to: ["anna@firma.test"], subject: "[Data Town] Test-Mail" });
    const [entry] = await listAudit(sql, { category: "admin", limit: 1 });
    expect(entry).toMatchObject({ action: "notifications.email_test", details: { ok: true, to: "anna@firma.test" } });
  });

  describe("Fertig, wenn: Alarm → Mail → MCP gesperrt → Aufgabe", () => {
    let mcpId = "";
    let provider: MemoryProvider;
    let taskId = "";

    it("verbindet einen MCP von Ben", async () => {
      mcpId = await createMcp("ben", "Claude von Ben");
      ({ provider } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
        const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
        return decision.json.redirectTo as string;
      }));
      const client = new Client({ name: "test-ki", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mcpId}`), { authProvider: provider }));
      await expect(client.listTools()).resolves.toBeDefined();
      await client.close();
    });

    it("5 fehlgeschlagene Logins: Alarm, Mails an Admins und Ben, MCP gesperrt, Aufgabe angelegt", async () => {
      await clearMailpit();
      await api("anna", "PUT", "/api/admin/notifications/collect", { address: "it@firma.test" });
      await failLogins(people.ben!.email, 4);
      expect(await evaluate()).toMatchObject({ alarms: 0 });
      await failLogins(people.ben!.email, 1);
      expect(await evaluate()).toMatchObject({ alarms: 1 });

      // MCP gesperrt, mit Vermerk der Regel.
      const mcp = ((await api("anna", "GET", "/api/admin/mcps")).json.mcps as { id: string; status: string; autoDisabled: { ruleLabel: string } | null }[])
        .find((entry) => entry.id === mcpId)!;
      expect(mcp).toMatchObject({ status: "disabled", autoDisabled: { ruleLabel: "Mehrere fehlgeschlagene Logins" } });

      // Aufgabe angelegt (Sperre legt immer eine an).
      const tasks = (await api("anna", "GET", "/api/admin/tasks")).json.tasks as { id: string; subjectId: string; title: string; lockedMcps: { id: string; stillLocked: boolean }[] }[];
      const task = tasks.find((entry) => entry.subjectId === people.ben!.id)!;
      expect(task.title).toBe("Mehrere fehlgeschlagene Logins: Konto Ben Mitarbeiter");
      expect(task.lockedMcps).toEqual([expect.objectContaining({ id: mcpId, stillLocked: true })]);
      taskId = task.id;

      // Mails über den Postausgang: an beide Admins, die Sammeladresse und Ben selbst.
      expect(await send()).toEqual({ sent: 4, failed: 0 });
      const messages = await mailpitMessages();
      for (const to of ["anna@firma.test", "otto@firma.test", "it@firma.test"]) {
        const [mail] = mailsTo(messages, to);
        expect(mail?.subject).toBe("[Data Town] Alarm: Mehrere fehlgeschlagene Logins");
        expect(mail?.text).toContain("Betroffen: Konto Ben Mitarbeiter");
        expect(mail?.text).toContain("Gemessen: 5 fehlgeschlagene Logins in 15 Minuten");
        expect(mail?.text).toContain(`${base}/aufgaben`);
      }
      const [notice] = mailsTo(messages, "ben@firma.test");
      expect(notice?.subject).toBe("[Data Town] Ihr MCP wurde gesperrt");
      expect(notice?.text).toContain("Ihr MCP „Claude von Ben“ wurde durch die Regel „Mehrere fehlgeschlagene Logins“ automatisch gesperrt");
      // Prüferin bekommt keine Alarm-Mail.
      expect(mailsTo(messages, "paula@firma.test")).toHaveLength(0);
      // Der Text liegt nach dem Versand nicht mehr im Postausgang.
      const leftovers = await sql`select 1 from outbox where status = 'sent' and body <> ''`;
      expect(leftovers.count).toBe(0);

      const alarm = (await listAudit(sql, { category: "system", limit: 20 })).find((entry) => entry.action === "alarm.triggered")!;
      expect(alarm.details).toMatchObject({
        rule: "failed_logins",
        subject: "Konto Ben Mitarbeiter",
        value: 5,
        threshold: 5,
        actions: { email: { status: "queued", recipients: 3 }, lock: { mcps: ["Claude von Ben"] }, lockNotice: { recipients: 1 } },
      });
    });

    it("die KI kommt nicht mehr durch, die Verbindung bleibt aber bestehen", async () => {
      const client = new Client({ name: "test-ki", version: "1.0.0" });
      await expect(
        client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mcpId}`), { authProvider: provider })),
      ).rejects.toThrow();
      const [grant] = await sql<{ revoked_at: Date | null }[]>`select revoked_at from oauth_grants where mcp_id = ${mcpId}`;
      expect(grant?.revoked_at).toBeNull();
    });

    it("löst innerhalb von 24 Stunden nicht erneut aus", async () => {
      await failLogins(people.ben!.email, 2);
      expect(await evaluate()).toMatchObject({ alarms: 0 });
    });

    it("wieder einschalten nur mit Begründung; danach geht es ohne neues Verbinden weiter", async () => {
      const without = await api("anna", "PATCH", `/api/admin/mcps/${mcpId}`, { status: "active" });
      expect(without.status).toBe(400);
      expect(without.json.message).toContain("Begründung");
      expect((await api("paula", "POST", `/api/admin/tasks/${taskId}/enable-mcps`, { reason: "x" })).status).toBe(403);

      const enabled = await api("anna", "POST", `/api/admin/tasks/${taskId}/enable-mcps`, { reason: "Ben hatte sein Passwort vergessen." });
      expect(enabled.json.results).toEqual([{ mcp: "Claude von Ben", status: "active" }]);
      const [entry] = (await listAudit(sql, { category: "admin", limit: 5 })).filter((item) => item.action === "mcp.enabled");
      expect(entry?.details).toMatchObject({ reason: "Ben hatte sein Passwort vergessen.", automaticRule: "failed_logins" });

      const client = new Client({ name: "test-ki", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${mcpId}`), { authProvider: provider }));
      await expect(client.listTools()).resolves.toBeDefined();
      await client.close();
    });

    it("erledigt die Aufgabe nur mit Notiz", async () => {
      expect((await api("anna", "POST", `/api/admin/tasks/${taskId}/done`, { note: " " })).status).toBe(400);
      const done = await api("anna", "POST", `/api/admin/tasks/${taskId}/done`, { note: "Mit Ben gesprochen." });
      expect(done.json.task).toMatchObject({ status: "done", doneNote: "Mit Ben gesprochen.", doneByLabel: "Anna Admin" });
      const open = (await api("anna", "GET", "/api/admin/tasks")).json.tasks as { id: string }[];
      expect(open.map((task) => task.id)).not.toContain(taskId);
      const all = (await api("anna", "GET", "/api/admin/tasks?status=all")).json.tasks as { id: string }[];
      expect(all.map((task) => task.id)).toContain(taskId);
    });
  });

  describe("MCP-Regeln mit Abweichung pro MCP", () => {
    let benMcp = "";
    let ownObject = "";
    let sharedObject = "";

    beforeAll(async () => {
      benMcp = ((await api("anna", "GET", "/api/admin/mcps")).json.mcps as { id: string; userId: string }[]).find((mcp) => mcp.userId === people.ben!.id)!.id;
      const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, health_status) values ('imap', 'Mail', 'green') returning id`;
      const [own] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name, classification, owner_user_id)
        values (${source!.id}, 'mbx:ben', 'mailbox', 'ben@firma.test', 'personal', ${people.ben!.id}) returning id`;
      const [shared] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name, classification)
        values (${source!.id}, 'mbx:kunden', 'mailbox', 'kunden@firma.test', 'personal') returning id`;
      ownObject = own!.id;
      sharedObject = shared!.id;
      await sql`update sources set alarm_health = health_status`;
    });

    it("viele Abfragen auf 🟡: das eigene Postfach zählt nicht, ein gemeinsames schon", async () => {
      const changed = await api("anna", "PUT", "/api/admin/alarm-rules/personal_queries", { enabled: true, threshold: 3, actions: ["email", "task"] });
      expect(changed.json.rule).toMatchObject({ threshold: 3 });
      for (let i = 0; i < 5; i++) await logToolCall("ben", benMcp, { objectId: ownObject, classification: "personal" });
      expect(await evaluate()).toMatchObject({ alarms: 0 });
      for (let i = 0; i < 4; i++) await logToolCall("ben", benMcp, { objectId: sharedObject, classification: "personal" });
      expect(await evaluate()).toMatchObject({ alarms: 1 });
      const tasks = (await api("anna", "GET", "/api/admin/tasks")).json.tasks as { rule: string; title: string; lockedMcps: unknown[] }[];
      expect(tasks.filter((task) => task.rule === "personal_queries")).toEqual([expect.objectContaining({ rule: "personal_queries", title: "Viele Abfragen auf 🟡 Daten: MCP „Claude von Ben“ (Ben Mitarbeiter)", lockedMcps: [] })]);
      // Ohne „MCPs sperren“ bleibt der MCP aktiv.
      expect((await api("anna", "GET", "/api/admin/mcps")).json.mcps).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: benMcp, status: "active" })]),
      );
    });

    it("ungewöhnlich viele Abfragen: Untergrenze und Abweichung pro MCP („aus“ oder eigene Schwelle)", async () => {
      await api("anna", "PUT", "/api/admin/alarm-rules/unusual_queries", { enabled: true, threshold: 5, minimum: 20, actions: ["email"] });
      const miaMcp = ((await api("anna", "GET", "/api/admin/mcps")).json.mcps as { id: string; userId: string }[]).find((mcp) => mcp.userId === people.mia!.id)!.id;
      for (let i = 0; i < 15; i++) await logToolCall("mia", miaMcp, {});
      // 15 Abfragen ohne Verlauf: unter der Untergrenze von 20.
      expect(await evaluate()).toMatchObject({ alarms: 0 });

      // Lockerer pro MCP ist erlaubt: für diesen MCP aus.
      const off = await api("anna", "PATCH", `/api/admin/mcps/${miaMcp}`, { alarmOverrides: { unusual_queries: { enabled: false } } });
      expect(off.json.mcp).toMatchObject({ alarmOverrides: { unusual_queries: { enabled: false } } });
      for (let i = 0; i < 10; i++) await logToolCall("mia", miaMcp, {});
      expect(await evaluate()).toMatchObject({ alarms: 0 });

      // Eigene, strengere Untergrenze: löst aus.
      await api("anna", "PATCH", `/api/admin/mcps/${miaMcp}`, { alarmOverrides: { unusual_queries: { enabled: true, threshold: 5, minimum: 10 } } });
      expect(await evaluate()).toMatchObject({ alarms: 1 });
      const view = await api("anna", "GET", `/api/mcps/${miaMcp}/effective`);
      expect(view.json.alarms).toEqual(
        expect.arrayContaining([expect.objectContaining({ rule: "unusual_queries", enabled: true, override: "ab 5× Durchschnitt, mindestens 10" })]),
      );
      const [entry] = (await listAudit(sql, { category: "admin", limit: 10 })).filter((item) => item.action === "mcp.alarm_overrides_changed");
      expect(entry).toBeDefined();
    });

    it("„MCPs sperren“ gibt es bei Quellen nicht; ohne Aktion wird die Regel ausgeschaltet", async () => {
      const lock = await api("anna", "PUT", "/api/admin/alarm-rules/source_red", { enabled: true, actions: ["email", "lock"] });
      expect(lock.status).toBe(400);
      const none = await api("anna", "PUT", "/api/admin/alarm-rules/unusual_queries", { enabled: true, threshold: 5, minimum: 20, actions: [] });
      expect(none.json).toMatchObject({ switchedOff: true, rule: { enabled: false, actions: ["email"] } });
    });
  });

  describe("Quelle steht auf 🔴: SMS mit Rückfall auf E-Mail, Kostenbremse, Entwarnung", () => {
    let sourceId = "";

    it("richtet SMS nur mit gültigem Schlüssel ein; Handynummer nur im internationalen Format", async () => {
      const wrong = await api("anna", "PUT", "/api/admin/notifications/sms", { provider: "seven", apiKey: "falsch", sender: "DataTown" });
      expect(wrong.status).toBe(400);
      expect(wrong.json.message).toContain("API-Schlüssel ungültig");
      const ok = await api("anna", "PUT", "/api/admin/notifications/sms", { provider: "seven", apiKey: FAKE_SMS_KEY, sender: "DataTown" });
      expect(ok.json).toMatchObject({ balance: 12.5, notifications: { sms: { configured: true, sender: "DataTown" } } });
      expect(JSON.stringify(ok.json)).not.toContain(FAKE_SMS_KEY);

      expect((await api("anna", "PUT", "/api/account/phone", { phone: "0170 1234567" })).status).toBe(400);
      expect((await api("anna", "PUT", "/api/account/phone", { phone: "+49 170 1234567" })).json).toEqual({ phone: "+491701234567" });
      expect((await api("anna", "GET", "/api/account")).json).toMatchObject({ phone: "+491701234567" });

      const test = await api("anna", "POST", "/api/admin/notifications/sms/test");
      expect(test.json).toMatchObject({ ok: true, to: "+491701234567" });
      expect(sms.sent.at(-1)).toMatchObject({ to: "+491701234567", from: "DataTown" });
    });

    it("Wechsel auf 🔴: SMS an Admins mit Nummer, E-Mail an alle, kein Doppel", async () => {
      await send();
      await clearMailpit();
      sms.sent.length = 0;
      const [source] = await sql<{ id: string }[]>`
        insert into sources (kind, name, health_status, alarm_health, health_checks)
        values ('github', 'GitHub acme', 'green', 'green', '[]') returning id`;
      sourceId = source!.id;
      expect(await evaluate()).toMatchObject({ alarms: 0 });
      await sql`update sources set health_status = 'red', health_checks = ${sql.json([{ id: "access", label: "Zugang", status: "red", message: "x" }])} where id = ${sourceId}`;
      expect(await evaluate()).toMatchObject({ alarms: 1 });
      await send();
      expect(sms.sent).toEqual([{ to: "+491701234567", from: "DataTown", text: "Data Town: Alarm „Quelle steht auf Rot“: Quelle GitHub acme. Details in der App." }]);
      const messages = await mailpitMessages();
      // Otto hat keine Nummer, bekommt aber ohnehin die Alarm-Mail: nur eine.
      expect(mailsTo(messages, "otto@firma.test")).toHaveLength(1);
      expect(mailsTo(messages, "anna@firma.test")).toHaveLength(1);
      expect(mailsTo(messages, "anna@firma.test")[0]!.text).toContain("Gemessen: Ampel 🔴 (Zugang)");
    });

    it("Entwarnung per E-Mail, wenn die Quelle wieder grün ist", async () => {
      await clearMailpit();
      await sql`update sources set health_status = 'green' where id = ${sourceId}`;
      expect(await evaluate()).toMatchObject({ allClear: 1 });
      await send();
      const messages = await mailpitMessages();
      expect(mailsTo(messages, "anna@firma.test").map((mail) => mail.subject)).toEqual(["[Data Town] Entwarnung: GitHub acme"]);
    });

    it("nur SMS: scheitert sie dreimal, geht stattdessen eine E-Mail raus", async () => {
      await clearMailpit();
      await api("anna", "PUT", "/api/admin/alarm-rules/source_red", { enabled: true, actions: ["sms"] });
      await sql`delete from alarms where rule = 'source_red'`;
      await sql`update sources set health_status = 'red' where id = ${sourceId}`;
      sms.state.sendCode = "500";
      expect(await evaluate()).toMatchObject({ alarms: 1 });
      await send();
      // Otto ohne Nummer bekommt sofort eine Mail statt SMS.
      expect(mailsTo(await mailpitMessages(), "otto@firma.test")[0]?.text).toContain("Statt SMS: keine Handynummer hinterlegt");
      for (let attempt = 0; attempt < 2; attempt++) {
        await sql`update outbox set next_attempt_at = now() where status = 'pending'`;
        await send();
      }
      const [row] = await sql<{ status: string; attempts: number; last_error: string }[]>`select status, attempts, last_error from outbox where channel = 'sms' order by created_at desc limit 1`;
      expect(row).toMatchObject({ status: "failed", attempts: 3, last_error: "Guthaben reicht nicht" });
      const fallback = mailsTo(await mailpitMessages(), "anna@firma.test");
      expect(fallback).toHaveLength(1);
      expect(fallback[0]!.text).toContain("Diese Nachricht sollte als SMS kommen: Guthaben reicht nicht");
      const failed = (await listAudit(sql, { category: "system", limit: 10 })).find((entry) => entry.action === "notification.failed");
      expect(failed?.details).toMatchObject({ channel: "sms", attempts: 3, error: "Guthaben reicht nicht", fallback: "email" });
      sms.state.sendCode = "100";
    });

    it("Kostenbremse: ab 20 SMS am Tag geht der Alarm per E-Mail raus", async () => {
      await clearMailpit();
      await sql`insert into outbox (channel, purpose, recipient, body, status) select 'sms', 'test', '+491700000000', '', 'sent' from generate_series(1, 20)`;
      await sql`delete from alarms where rule = 'source_red'`;
      await sql`update sources set health_status = 'green', alarm_health = 'green' where id = ${sourceId}`;
      await sql`update sources set health_status = 'red' where id = ${sourceId}`;
      const before = sms.sent.length;
      expect(await evaluate()).toMatchObject({ alarms: 1 });
      await send();
      expect(sms.sent.length).toBe(before);
      expect(mailsTo(await mailpitMessages(), "anna@firma.test")[0]?.text).toContain("Statt SMS: SMS-Tageslimit erreicht");
    });
  });

  it("verschickt den Einladungslink per E-Mail, aber nur einen gültigen Link der Person", async () => {
    await clearMailpit();
    const created = await api("anna", "POST", "/api/admin/users", { displayName: "Neu Mitarbeiter", email: "neu@firma.test" });
    const user = created.json.user as { id: string };
    const link = created.json.link as string;
    expect((await api("anna", "POST", `/api/admin/users/${people.ben!.id}/send-link`, { link })).status).toBe(400);
    expect((await api("anna", "POST", `/api/admin/users/${user.id}/send-link`, { link: `${base}/einladung/erfunden` })).status).toBe(400);
    const sent = await api("anna", "POST", `/api/admin/users/${user.id}/send-link`, { link });
    expect(sent.json).toEqual({ ok: true, to: "neu@firma.test" });
    await send();
    const [mail] = mailsTo(await mailpitMessages(), "neu@firma.test");
    expect(mail?.subject).toBe("[Data Town] Einladung");
    expect(mail?.text).toContain(link);
    const rows = await sql`select 1 from outbox where purpose = 'invite' and body like ${`%${link}%`}`;
    expect(rows.count).toBe(0);
  });

  it("das Log bleibt eine lückenlose Kette, ohne Passwörter und Schlüssel", async () => {
    expect((await verifyAuditChain(sql)).ok).toBe(true);
    const all = await sql<{ details: unknown }[]>`select details from audit_log`;
    const text = JSON.stringify(all);
    expect(text).not.toContain("geheimes-smtp-passwort");
    expect(text).not.toContain(FAKE_SMS_KEY);
  });
});
