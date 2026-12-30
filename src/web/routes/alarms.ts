import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAudit, appendAuditTx } from "../../audit/audit.js";
import { getUserLink } from "../../auth/accounts.js";
import { getUser, userLabel } from "../../auth/users.js";
import { completeTask, getTask, listTasks, SECURITY_TASK_RULE } from "../../alarms/tasks.js";
import {
  ALARM_ACTIONS,
  ALARM_RULE_IDS,
  allowedActions,
  getAlarmRules,
  saveAlarmRule,
  type AlarmAction,
  type AlarmRuleId,
} from "../../alarms/rules.js";
import { sendMail } from "../../notify/mailer.js";
import { enqueue } from "../../notify/outbox.js";
import {
  getNotificationView,
  getSmsConfig,
  getSmtpConfig,
  saveCollectAddress,
  saveSmsConfig,
  saveSmtpConfig,
  storedSmsKey,
  type SmtpConfig,
} from "../../notify/settings.js";
import { createSmsProvider } from "../../notify/sms.js";
import { verifySmtp } from "../../notify/mailer.js";
import { getMcp } from "../../mcp/mcps.js";
import { baseUrl, currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";
import { reenableMcp } from "./mcps.js";
import { emailSchema } from "./setup.js";

/**
 * M5 (KONZEPT.md, Abschnitt 9): Benachrichtigungen (E-Mail-Versand, SMS, Sammeladresse), Alarmregeln, Aufgabenliste,
 * Handynummer unter „Mein Konto“ und Einladungslinks per E-Mail.
 * Bedienen: Admins. Lesen: Prüfer (bei Benachrichtigungen nur, ob etwas eingerichtet ist).
 */

const hostSchema = z
  .string()
  .trim()
  .min(1, "Bitte den Server angeben.")
  .max(253)
  .regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:]+\]$/, "Ungültiger Servername.");

const smtpSchema = z.object({
  host: hostSchema,
  port: z.number().int().min(1).max(65535, "Ungültiger Port."),
  // "none" nur über die Schnittstelle, für lokale Testserver (die Oberfläche bietet es nicht an).
  security: z.enum(["tls", "starttls", "none"], "Bitte TLS oder STARTTLS wählen."),
  user: z.string().trim().max(320).optional().nullable(),
  /** Leer lassen = bisheriges Passwort behalten, nur bei gleichem Server und Benutzer. */
  password: z.string().max(1000).optional().nullable(),
  fromAddress: emailSchema,
  fromName: z.string().trim().min(1, "Bitte einen Absender-Namen angeben.").max(120).default("Data Town"),
});

const smsSchema = z.object({
  provider: z.literal("seven", "Unbekannter SMS-Anbieter."),
  /** Leer lassen = bisherigen Schlüssel behalten. */
  apiKey: z.string().trim().max(500).optional().nullable(),
  sender: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{1,11}$|^[0-9]{1,16}$/, "Absenderkennung: höchstens 11 Buchstaben und Ziffern (oder 16 Ziffern).")
    .default("DataTown"),
});

const collectSchema = z.object({ address: emailSchema.nullable() });

const ruleSchema = z.object({
  enabled: z.boolean(),
  threshold: z.number().int().min(1, "Die Schwelle muss mindestens 1 sein.").max(100000).nullable().optional(),
  minimum: z.number().int().min(1, "Die Untergrenze muss mindestens 1 sein.").max(100000).nullable().optional(),
  windowMinutes: z.number().int().min(1).max(1440).optional(),
  actions: z.array(z.enum(ALARM_ACTIONS as [AlarmAction, ...AlarmAction[]], "Unbekannte Aktion.")).max(4),
});

const phoneSchema = z.object({
  phone: z
    .string()
    .trim()
    .transform((value) => value.replace(/[\s/()-]/g, ""))
    .pipe(z.string().regex(/^\+[1-9][0-9]{6,14}$/, "Bitte im internationalen Format angeben, z.B. +49 170 1234567."))
    .nullable(),
});

const noteSchema = z.object({ note: z.string().trim().min(1, "Bitte eine kurze Notiz angeben.").max(1000, "Die Notiz ist zu lang.") });
const reasonSchema = z.object({ reason: z.string().trim().min(1, "Bitte eine Begründung angeben.").max(500, "Die Begründung ist zu lang.") });

export function registerAlarmRoutes(app: FastifyInstance, deps: AppDeps): void {
  // ---- Benachrichtigungen ------------------------------------------------------------------------------------

  app.get("/api/admin/notifications", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    const view = await getNotificationView(deps.sql);
    if (session.user.role === "admin") return reply.send({ notifications: view });
    // Prüfer sehen nur, ob etwas eingerichtet ist.
    return reply.send({
      notifications: { email: { configured: view.email.configured }, sms: { configured: view.sms.configured }, collectAddress: null },
    });
  });

  /** E-Mail-Versand einrichten: Verbindung und Anmeldung werden geprüft, sonst wird nicht gespeichert. */
  app.put<{ Body: unknown }>("/api/admin/notifications/email", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = smtpSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const user = input.user?.trim() || null;
    let password = user && input.password ? input.password : null;
    if (user && !password) {
      const stored = await getSmtpConfig(deps.sql, deps.vault);
      // Sonst ließe sich das verborgene Passwort über einen eigenen Server auslesen.
      const same = stored && stored.host === input.host && stored.port === input.port && stored.security === input.security && stored.user === user;
      if (stored?.password && !same) {
        return reply.code(400).send({ error: "password_required", message: "Bei geändertem Server, Port, Verschlüsselung oder Benutzer bitte das Passwort neu eingeben." });
      }
      password = stored?.password ?? null;
    }
    const config: SmtpConfig = { host: input.host, port: input.port, security: input.security, user, password, fromAddress: input.fromAddress, fromName: input.fromName };
    try {
      await verifySmtp(config);
    } catch (error) {
      return reply.code(400).send({ error: "smtp", message: `Nicht gespeichert. ${error instanceof Error ? error.message : String(error)}` });
    }
    await deps.sql.begin(async (tx) => {
      await saveSmtpConfig(tx, deps.vault, config, session.user.id);
      await appendAuditTx(tx, {
        category: "admin",
        action: "notifications.email_saved",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "notifications",
        details: { host: config.host, port: config.port, security: config.security, user: config.user, fromAddress: config.fromAddress },
      });
    });
    return reply.send({ notifications: await getNotificationView(deps.sql) });
  });

  app.delete("/api/admin/notifications/email", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    await deps.sql.begin(async (tx) => {
      await saveSmtpConfig(tx, deps.vault, null, session.user.id);
      await appendAuditTx(tx, {
        category: "admin",
        action: "notifications.email_removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "notifications",
      });
    });
    return reply.send({ notifications: await getNotificationView(deps.sql) });
  });

  /** Test-Mail an die eigene Adresse des Admins, direkt (nicht über den Postausgang). */
  app.post("/api/admin/notifications/email/test", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const config = await getSmtpConfig(deps.sql, deps.vault);
    if (!config) return reply.code(409).send({ error: "not_configured", message: "Es ist noch kein E-Mail-Versand eingerichtet." });
    let ok = true;
    let result: string;
    try {
      result = await sendMail(config, {
        to: session.user.email,
        subject: "[Data Town] Test-Mail",
        text: [
          "Diese Test-Mail hat Data Town über Ihren SMTP-Server verschickt.",
          "",
          `Server: ${config.host}:${config.port} (${config.security.toUpperCase()})`,
          `Angefordert von: ${userLabel(session.user)}`,
          "",
          "Alarme und Einladungen kommen auf demselben Weg.",
        ].join("\n"),
      });
    } catch (error) {
      ok = false;
      result = error instanceof Error ? error.message : String(error);
    }
    await appendAudit(deps.sql, {
      category: "admin",
      action: "notifications.email_test",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "notifications",
      details: { to: session.user.email, ok, result: result.slice(0, 300) },
    });
    if (!ok) return reply.code(502).send({ error: "smtp", message: result });
    return reply.send({ ok: true, to: session.user.email, result });
  });

  /** SMS einrichten: Der Schlüssel wird mit einer Abfrage des Kontostands geprüft (kostet nichts). */
  app.put<{ Body: unknown }>("/api/admin/notifications/sms", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = smsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const apiKey = parsed.data.apiKey || (await storedSmsKey(deps.sql, deps.vault));
    if (!apiKey) return reply.code(400).send({ error: "invalid", message: "Bitte den API-Schlüssel angeben." });
    const config = { provider: parsed.data.provider, apiKey, sender: parsed.data.sender };
    let balance: number | null;
    try {
      ({ balance } = await createSmsProvider(config, deps.fetch).check());
    } catch (error) {
      return reply.code(400).send({ error: "sms", message: `Nicht gespeichert. ${error instanceof Error ? error.message : String(error)}` });
    }
    await deps.sql.begin(async (tx) => {
      await saveSmsConfig(tx, deps.vault, config, session.user.id);
      await appendAuditTx(tx, {
        category: "admin",
        action: "notifications.sms_saved",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "notifications",
        details: { provider: config.provider, sender: config.sender },
      });
    });
    return reply.send({ notifications: await getNotificationView(deps.sql), balance });
  });

  app.delete("/api/admin/notifications/sms", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    await deps.sql.begin(async (tx) => {
      await saveSmsConfig(tx, deps.vault, null, session.user.id);
      await appendAuditTx(tx, {
        category: "admin",
        action: "notifications.sms_removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "notifications",
      });
    });
    return reply.send({ notifications: await getNotificationView(deps.sql) });
  });

  /** Test-SMS an die eigene Handynummer des Admins. */
  app.post("/api/admin/notifications/sms/test", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const config = await getSmsConfig(deps.sql, deps.vault);
    if (!config) return reply.code(409).send({ error: "not_configured", message: "Es ist noch kein SMS-Konto eingerichtet." });
    const [row] = await deps.sql<{ phone: string | null }[]>`select phone from users where id = ${session.user.id}`;
    if (!row?.phone) return reply.code(409).send({ error: "no_phone", message: "Bitte zuerst unter „Mein Konto“ Ihre Handynummer hinterlegen." });
    let ok = true;
    let message = "angenommen";
    try {
      await createSmsProvider(config, deps.fetch).send(row.phone, "Data Town: Test-SMS. Alarme kommen auf demselben Weg.");
    } catch (error) {
      ok = false;
      message = error instanceof Error ? error.message : String(error);
    }
    await appendAudit(deps.sql, {
      category: "admin",
      action: "notifications.sms_test",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "notifications",
      details: { to: row.phone, ok, result: message.slice(0, 300) },
    });
    if (!ok) return reply.code(502).send({ error: "sms", message });
    return reply.send({ ok: true, to: row.phone, result: message });
  });

  app.put<{ Body: unknown }>("/api/admin/notifications/collect", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const body = request.body as { address?: unknown } | undefined;
    const parsed = collectSchema.safeParse({ address: body?.address === "" ? null : body?.address ?? null });
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const before = (await getNotificationView(deps.sql)).collectAddress;
    if (before !== parsed.data.address) {
      await deps.sql.begin(async (tx) => {
        await saveCollectAddress(tx, parsed.data.address, session.user.id);
        await appendAuditTx(tx, {
          category: "admin",
          action: "notifications.collect_changed",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "notifications",
          details: { from: before, to: parsed.data.address },
        });
      });
    }
    return reply.send({ notifications: await getNotificationView(deps.sql) });
  });

  // ---- Alarmregeln -------------------------------------------------------------------------------------------

  app.get("/api/admin/alarm-rules", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const [rules, overrides] = await Promise.all([
      getAlarmRules(deps.sql),
      deps.sql<{ id: string; name: string; user_label: string; alarm_overrides: Record<string, unknown> }[]>`
        select m.id, m.name, coalesce(u.display_name, u.email) as user_label, m.alarm_overrides
        from mcps m join users u on u.id = m.user_id where m.alarm_overrides <> '{}'::jsonb order by lower(m.name)`,
    ]);
    return reply.send({
      rules,
      overrides: overrides.map((row) => ({ mcpId: row.id, mcp: row.name, user: row.user_label, overrides: row.alarm_overrides })),
    });
  });

  app.put<{ Params: { rule: string }; Body: unknown }>("/api/admin/alarm-rules/:rule", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const id = request.params.rule as AlarmRuleId;
    if (!ALARM_RULE_IDS.includes(id)) return reply.code(404).send({ error: "not_found", message: "Unbekannte Regel." });
    const parsed = ruleSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const before = (await getAlarmRules(deps.sql)).find((rule) => rule.rule === id)!;
    const actions = [...new Set(parsed.data.actions)];
    const notAllowed = actions.find((action) => !allowedActions(id).includes(action));
    if (notAllowed) return reply.code(400).send({ error: "invalid", message: "„MCPs sperren“ gibt es bei dieser Regel nicht. Eine Quelle stoppt nur der Not-Aus." });
    // Ohne Aktion wird die Regel ausgeschaltet.
    const enabled = parsed.data.enabled && actions.length > 0;
    const input = {
      enabled,
      threshold: id === "source_red" ? null : (parsed.data.threshold ?? before.threshold),
      minimum: id === "unusual_queries" ? (parsed.data.minimum ?? before.minimum) : null,
      windowMinutes: id === "failed_logins" ? (parsed.data.windowMinutes ?? before.windowMinutes) : before.windowMinutes,
      actions: actions.length > 0 ? actions : before.actions,
    };
    if (id !== "source_red" && !input.threshold) return reply.code(400).send({ error: "invalid", message: "Bitte eine Schwelle angeben." });
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of ["enabled", "threshold", "minimum", "windowMinutes", "actions"] as const) {
      if (JSON.stringify(before[key]) !== JSON.stringify(input[key])) changes[key] = { from: before[key], to: input[key] };
    }
    if (Object.keys(changes).length > 0) {
      await deps.sql.begin(async (tx) => {
        await saveAlarmRule(tx, id, input, session.user.id);
        await appendAuditTx(tx, {
          category: "admin",
          action: "alarm_rule.changed",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "alarm_rule",
          targetId: id,
          details: { rule: id, ruleLabel: before.label, changes },
        });
      });
    }
    return reply.send({ rule: (await getAlarmRules(deps.sql)).find((rule) => rule.rule === id), switchedOff: parsed.data.enabled && !enabled });
  });

  // ---- Aufgaben ----------------------------------------------------------------------------------------------

  app.get<{ Querystring: { status?: string } }>("/api/admin/tasks", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const status = request.query.status === "all" ? "all" : "open";
    return reply.send({ tasks: await listTasks(deps.sql, { status }) });
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/admin/tasks/:id/done", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = noteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const task = z.uuid().safeParse(request.params.id).success ? await getTask(deps.sql, request.params.id) : null;
    if (!task || task.status !== "open") return reply.code(404).send({ error: "not_found", message: "Keine offene Aufgabe mit dieser Kennung." });
    if (task.rule === SECURITY_TASK_RULE) {
      return reply.code(409).send({ error: "automatic", message: "Diese Aufgabe schließt sich selbst, sobald alles neu bestätigt ist." });
    }
    const by = { id: session.user.id, label: userLabel(session.user) };
    await deps.sql.begin(async (tx) => {
      if (!(await completeTask(tx, task.id, by, parsed.data.note))) return;
      await appendAuditTx(tx, {
        category: "admin",
        action: "task.done",
        actorUserId: by.id,
        actorLabel: by.label,
        targetType: "task",
        targetId: task.id,
        details: {
          title: task.title,
          note: parsed.data.note,
          ...(task.lockedMcps.some((mcp) => mcp.stillLocked) ? { stillLocked: task.lockedMcps.filter((mcp) => mcp.stillLocked).map((mcp) => mcp.name) } : {}),
        },
      });
    });
    return reply.send({ task: await getTask(deps.sql, task.id) });
  });

  /** MCPs, die mit dieser Aufgabe automatisch gesperrt wurden, wieder einschalten (mit Begründung). */
  app.post<{ Params: { id: string }; Body: unknown }>("/api/admin/tasks/:id/enable-mcps", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const task = z.uuid().safeParse(request.params.id).success ? await getTask(deps.sql, request.params.id) : null;
    if (!task) return reply.code(404).send({ error: "not_found", message: "Aufgabe nicht gefunden." });
    const results: { mcp: string; status: "active" | "pending" }[] = [];
    await deps.sql.begin(async (tx) => {
      for (const entry of task.lockedMcps.filter((mcp) => mcp.stillLocked)) {
        const mcp = await getMcp(tx, entry.id);
        if (!mcp?.autoDisabled) continue;
        results.push({ mcp: mcp.name, status: await reenableMcp(tx, session.user, mcp, parsed.data.reason, deps.config.PUBLIC_URL) });
      }
    });
    if (results.length === 0) return reply.code(409).send({ error: "nothing", message: "Kein MCP dieser Aufgabe ist noch gesperrt." });
    return reply.send({ results, task: await getTask(deps.sql, task.id) });
  });

  // ---- Handynummer und Einladungen per E-Mail -----------------------------------------------------------------

  app.put<{ Body: unknown }>("/api/account/phone", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    const body = request.body as { phone?: unknown } | undefined;
    const parsed = phoneSchema.safeParse({ phone: body?.phone === "" ? null : body?.phone ?? null });
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const [before] = await deps.sql<{ phone: string | null }[]>`select phone from users where id = ${session.user.id}`;
    if (before?.phone !== parsed.data.phone) {
      await deps.sql`update users set phone = ${parsed.data.phone} where id = ${session.user.id}`;
      await appendAudit(deps.sql, {
        category: "admin",
        action: parsed.data.phone ? "account.phone_set" : "account.phone_removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: session.user.id,
      });
    }
    return reply.send({ phone: parsed.data.phone });
  });

  /**
   * Einladungs- oder Rücksetz-Link per E-Mail an die Person. Die Oberfläche schickt den Link zurück, den sie gerade
   * bekommen hat; er muss zu dieser Person gehören und gültig sein. Der Text verlässt den Postausgang nach dem Versand.
   */
  app.post<{ Params: { id: string }; Body: unknown }>("/api/admin/users/:id/send-link", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = z.object({ link: z.string().max(2000) }).safeParse(request.body);
    if (!parsed.success || !z.uuid().safeParse(request.params.id).success) return reply.code(400).send({ error: "invalid", message: "Ungültige Anfrage." });
    const target = await getUser(deps.sql, request.params.id);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Nutzer nicht gefunden." });
    const base = baseUrl(request, deps);
    const prefix = `${base}/einladung/`;
    const token = parsed.data.link.startsWith(prefix) ? parsed.data.link.slice(prefix.length) : "";
    const link = token ? await getUserLink(deps.sql, token) : null;
    if (!link || link.user.id !== target.id) {
      return reply.code(400).send({ error: "invalid_link", message: "Der Link ist nicht mehr gültig. Bitte einen neuen Link erzeugen." });
    }
    if (!(await getNotificationView(deps.sql)).email.configured) {
      return reply.code(409).send({ error: "not_configured", message: "Es ist noch kein E-Mail-Versand eingerichtet (Seite „Regeln“)." });
    }
    const invite = link.purpose === "invite";
    const expires = new Intl.DateTimeFormat("de-DE", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date(link.expiresAt));
    await enqueue(deps.sql, {
      channel: "email",
      purpose: "invite",
      recipient: target.email,
      subject: invite ? "[Data Town] Einladung" : "[Data Town] Neues Passwort festlegen",
      body: [
        `Hallo ${target.displayName ?? target.email},`,
        "",
        invite
          ? `${userLabel(session.user)} hat Sie zu Data Town eingeladen. Über diesen Link legen Sie Ihr Passwort fest:`
          : `${userLabel(session.user)} hat Ihr Konto bei Data Town zurückgesetzt. Über diesen Link legen Sie ein neues Passwort fest:`,
        "",
        `${prefix}${token}`,
        "",
        `Der Link gilt bis ${expires} und nur einmal.`,
        "Wenn Sie damit nicht gerechnet haben, wenden Sie sich bitte an Ihre IT.",
      ].join("\n"),
    });
    await appendAudit(deps.sql, {
      category: "admin",
      action: "user.link_emailed",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "user",
      targetId: target.id,
      details: { user: userLabel(target), email: target.email, purpose: link.purpose },
    });
    return reply.send({ ok: true, to: target.email });
  });
}
