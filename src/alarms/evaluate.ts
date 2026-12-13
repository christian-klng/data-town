import type postgres from "postgres";
import { appendAuditTx } from "../audit/audit.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { enqueue, smsSentToday } from "../notify/outbox.js";
import { getNotificationView } from "../notify/settings.js";
import {
  ALARM_ACTION_LABELS,
  ALARM_RULE_LABELS,
  describeCondition,
  getAlarmRules,
  ruleForMcp,
  type AlarmOverrides,
  type AlarmRule,
  type AlarmRuleId,
} from "./rules.js";
import { openOrRetrigger, type SubjectType, type TaskDetails } from "./tasks.js";

/**
 * Auswertung der Alarmregeln im Worker (KONZEPT.md, Abschnitt 9), jede Minute:
 * - Grundlage ist das Log (MCP-Aufrufe, fehlgeschlagene Logins) und der Zustand der Quellen.
 * - Pro Regel und Betroffenem höchstens ein Alarm in 24 Stunden. Bei Quellen zählt der Wechsel auf 🔴,
 *   der Wechsel zurück bringt eine Entwarnung per E-Mail.
 * - Aktionen: E-Mail an alle aktiven Admins (und die Sammeladresse), SMS an Admins mit Handynummer (Rückfall auf
 *   E-Mail, höchstens 20 pro Tag), Aufgabe, MCPs sperren (dann immer auch eine Aufgabe und eine Mail an die Person).
 * - Jeder Alarm steht im Log als Ereignis des Systems mit Regel, Betroffenem, Wert, Schwelle und Aktionen.
 */

export interface AlarmDeps {
  sql: Sql;
  vault: Vault;
  logger: Logger;
  /** Öffentliche Adresse für Links in Mails, wenn bekannt. */
  publicUrl?: string;
}

/** Kostenbremse: höchstens so viele SMS pro Tag und Instanz. */
export const SMS_PER_DAY = 20;
const DEDUP_HOURS = 24;
/** Fester Schlüssel, damit nie zwei Worker gleichzeitig auswerten. */
const ALARM_LOCK_ID = 7_412_005;

type Tx = postgres.TransactionSql;

interface Finding {
  rule: AlarmRuleId;
  subjectType: SubjectType;
  subjectId: string;
  subjectLabel: string;
  value: number;
  threshold: number;
  /** Lesbarer Messwert, z.B. „140 Abfragen in der letzten Stunde“. */
  measured: string;
  condition: string;
  userId: string | null;
  userLabel: string | null;
  mcpId: string | null;
  mcpName: string | null;
  sourceId: string | null;
  sourceName: string | null;
  windowMinutes: number;
}

export interface EvaluationResult {
  alarms: number;
  allClear: number;
}

export async function evaluateAlarms(deps: AlarmDeps): Promise<EvaluationResult> {
  return deps.sql.begin(async (tx) => {
    const [lock] = await tx<{ locked: boolean }[]>`select pg_try_advisory_xact_lock(${ALARM_LOCK_ID}) as locked`;
    if (!lock?.locked) return { alarms: 0, allClear: 0 };
    const rules = await getAlarmRules(tx);
    const byId = new Map(rules.map((rule) => [rule.rule, rule]));
    const findings: Finding[] = [];
    if (byId.get("unusual_queries")?.enabled) findings.push(...(await unusualQueries(tx, byId.get("unusual_queries")!)));
    if (byId.get("personal_queries")?.enabled) findings.push(...(await personalQueries(tx, byId.get("personal_queries")!)));
    if (byId.get("failed_logins")?.enabled) findings.push(...(await failedLogins(tx, byId.get("failed_logins")!)));
    const sources = await sourceChanges(tx, byId.get("source_red")!);
    findings.push(...sources.red);

    let alarms = 0;
    for (const finding of findings) {
      if (await recentlyAlarmed(tx, finding.rule, finding.subjectId)) continue;
      await fire(deps, tx, byId.get(finding.rule)!, finding);
      alarms++;
    }
    for (const source of sources.clear) await allClear(deps, tx, byId.get("source_red")!, source);
    return { alarms, allClear: sources.clear.length };
  });
}

// ---- Bedingungen --------------------------------------------------------------------------------------------

interface McpInfo {
  id: string;
  name: string;
  user_id: string;
  user_label: string;
  alarm_overrides: AlarmOverrides;
}

async function mcpInfo(tx: Tx, ids: string[]): Promise<Map<string, McpInfo>> {
  if (ids.length === 0) return new Map();
  const rows = await tx<McpInfo[]>`
    select m.id, m.name, m.user_id, coalesce(u.display_name, u.email) as user_label, m.alarm_overrides
    from mcps m join users u on u.id = m.user_id where m.id = any(${ids}::uuid[])`;
  return new Map(rows.map((row) => [row.id, row]));
}

function mcpFinding(rule: AlarmRule, mcp: McpInfo, value: number, threshold: number, measured: string, condition: string): Finding {
  return {
    rule: rule.rule,
    subjectType: "mcp",
    subjectId: mcp.id,
    subjectLabel: `MCP „${mcp.name}“ (${mcp.user_label})`,
    value,
    threshold,
    measured,
    condition,
    userId: mcp.user_id,
    userLabel: mcp.user_label,
    mcpId: mcp.id,
    mcpName: mcp.name,
    sourceId: null,
    sourceName: null,
    windowMinutes: rule.windowMinutes,
  };
}

/** Mehr als Faktor × Durchschnitt (Stunden mit Abfragen in den letzten 14 Tagen) und mindestens die Untergrenze. */
async function unusualQueries(tx: Tx, rule: AlarmRule): Promise<Finding[]> {
  const recent = await tx<{ mcp_id: string; n: number }[]>`
    select target_id as mcp_id, count(*)::int as n from audit_log
    where category = 'mcp' and action = 'mcp.tool_call' and target_id is not null
      and at > now() - make_interval(mins => ${rule.windowMinutes})
    group by target_id`;
  const mcps = await mcpInfo(tx, recent.map((row) => row.mcp_id));
  const findings: Finding[] = [];
  for (const row of recent) {
    const mcp = mcps.get(row.mcp_id);
    if (!mcp) continue;
    const effective = ruleForMcp(rule, mcp.alarm_overrides);
    if (!effective.enabled || row.n < effective.minimum) continue;
    const [baseline] = await tx<{ avg: number | null; hours: number }[]>`
      select avg(c)::float as avg, count(*)::int as hours from (
        select date_trunc('hour', at) as h, count(*) as c from audit_log
        where category = 'mcp' and target_id = ${row.mcp_id} and action = 'mcp.tool_call'
          and at > now() - interval '14 days' and at <= now() - make_interval(mins => ${rule.windowMinutes})
        group by 1) as hourly`;
    const average = baseline?.avg ?? 0;
    if (row.n <= effective.threshold * average) continue;
    const avgText = average > 0 ? `Durchschnitt ${Math.round(average * 10) / 10} pro Stunde` : "noch kein Durchschnitt";
    findings.push(
      mcpFinding(
        rule,
        mcp,
        row.n,
        Math.max(effective.minimum, Math.ceil(effective.threshold * average)),
        `${row.n} Abfragen in der letzten Stunde (${avgText})`,
        describeCondition({ ...rule, threshold: effective.threshold, minimum: effective.minimum }),
      ),
    );
  }
  return findings;
}

/** Abfragen auf 🟡-Objekte (mit geerbter Stufe), ohne das eigene persönliche Postfach. */
async function personalQueries(tx: Tx, rule: AlarmRule): Promise<Finding[]> {
  const recent = await tx<{ mcp_id: string; n: number }[]>`
    select a.target_id as mcp_id, count(*)::int as n
    from audit_log a
    left join source_objects o on o.id = case
      when a.details->>'objectId' ~ '^[0-9a-f-]{36}$' then (a.details->>'objectId')::uuid end
    where a.category = 'mcp' and a.action = 'mcp.tool_call' and a.target_id is not null
      and a.at > now() - make_interval(mins => ${rule.windowMinutes})
      and a.details->>'classification' = 'personal'
      and (o.owner_user_id is null or o.owner_user_id is distinct from a.actor_user_id)
    group by a.target_id`;
  const mcps = await mcpInfo(tx, recent.map((row) => row.mcp_id));
  const findings: Finding[] = [];
  for (const row of recent) {
    const mcp = mcps.get(row.mcp_id);
    if (!mcp) continue;
    const effective = ruleForMcp(rule, mcp.alarm_overrides);
    if (!effective.enabled || row.n <= effective.threshold) continue;
    findings.push(
      mcpFinding(
        rule,
        mcp,
        row.n,
        effective.threshold,
        `${row.n} Abfragen auf 🟡-Objekte in der letzten Stunde`,
        describeCondition({ ...rule, threshold: effective.threshold }),
      ),
    );
  }
  return findings;
}

/** Fehlversuche (Passwort oder zweiter Faktor) pro Konto im Zeitfenster. */
async function failedLogins(tx: Tx, rule: AlarmRule): Promise<Finding[]> {
  const threshold = rule.threshold ?? 5;
  const rows = await tx<{ user_id: string; n: number; label: string }[]>`
    select a.actor_user_id as user_id, count(*)::int as n, coalesce(u.display_name, u.email) as label
    from audit_log a join users u on u.id = a.actor_user_id
    where a.action = 'login.failed' and a.at > now() - make_interval(mins => ${rule.windowMinutes})
    group by a.actor_user_id, u.display_name, u.email
    having count(*) >= ${threshold}`;
  return rows.map((row) => ({
    rule: rule.rule,
    subjectType: "user" as const,
    subjectId: row.user_id,
    subjectLabel: `Konto ${row.label}`,
    value: row.n,
    threshold,
    measured: `${row.n} fehlgeschlagene Logins in ${rule.windowMinutes} Minuten`,
    condition: describeCondition(rule),
    userId: row.user_id,
    userLabel: row.label,
    mcpId: null,
    mcpName: null,
    sourceId: null,
    sourceName: null,
    windowMinutes: rule.windowMinutes,
  }));
}

interface SourceState {
  id: string;
  name: string;
  health_status: string;
  alarm_health: string | null;
  health_checks: { label: string; status: string }[];
}

/** Wechsel auf 🔴 und zurück. Quellen im Not-Aus werden nicht geprüft und behalten ihren letzten Zustand. */
async function sourceChanges(tx: Tx, rule: AlarmRule): Promise<{ red: Finding[]; clear: SourceState[] }> {
  const rows = await tx<SourceState[]>`
    select s.id, s.name, s.health_status, s.alarm_health, s.health_checks from sources s
    where not exists (select 1 from emergency_stops e where e.scope = 'source' and e.source_id = s.id and e.ended_at is null)`;
  const red: Finding[] = [];
  const clear: SourceState[] = [];
  for (const row of rows) {
    if (row.health_status === row.alarm_health) continue;
    if (rule.enabled && row.health_status === "red") {
      const failing = (row.health_checks ?? []).filter((check) => check.status === "red").map((check) => check.label);
      red.push({
        rule: "source_red",
        subjectType: "source",
        subjectId: row.id,
        subjectLabel: `Quelle „${row.name}“`,
        value: 1,
        threshold: 1,
        measured: `Ampel 🔴${failing.length ? ` (${[...new Set(failing)].join(", ")})` : ""}`,
        condition: describeCondition(rule),
        userId: null,
        userLabel: null,
        mcpId: null,
        mcpName: null,
        sourceId: row.id,
        sourceName: row.name,
        windowMinutes: rule.windowMinutes,
      });
    } else if (rule.enabled && row.alarm_health === "red" && (row.health_status === "green" || row.health_status === "yellow")) {
      const [last] = await tx<{ kind: string }[]>`
        select kind from alarms where rule = 'source_red' and subject_id = ${row.id} order by triggered_at desc limit 1`;
      if (last?.kind === "alarm") clear.push(row);
    }
    await tx`update sources set alarm_health = ${row.health_status} where id = ${row.id}`;
  }
  return { red, clear };
}

async function recentlyAlarmed(tx: Tx, rule: AlarmRuleId, subjectId: string): Promise<boolean> {
  const [row] = await tx<{ found: boolean }[]>`
    select exists (
      select 1 from alarms where rule = ${rule} and subject_id = ${subjectId} and kind = 'alarm'
        and triggered_at > now() - make_interval(hours => ${DEDUP_HOURS})) as found`;
  return row?.found === true;
}

// ---- Aktionen -----------------------------------------------------------------------------------------------

interface Recipient {
  id: string;
  email: string;
  phone: string | null;
}

async function admins(tx: Tx): Promise<Recipient[]> {
  return tx<Recipient[]>`select id, email, phone from users where role = 'admin' and active order by email`;
}

async function timezone(tx: Tx): Promise<string> {
  const [row] = await tx<{ timezone: string }[]>`select timezone from rule_settings`;
  return row?.timezone ?? "Europe/Berlin";
}

function formatTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(date);
}

/** Regelname ohne Symbole, für SMS (Sonderzeichen machen SMS teurer). */
function smsLabel(rule: AlarmRuleId): string {
  return ALARM_RULE_LABELS[rule].replace("🔴", "Rot").replace("🟡", "Gelb");
}

async function fire(deps: AlarmDeps, tx: Tx, rule: AlarmRule, finding: Finding): Promise<void> {
  const now = new Date();
  const tz = await timezone(tx);
  const [alarm] = await tx<{ id: string }[]>`
    insert into alarms (rule, subject_type, subject_id, subject_label, value, threshold, details)
    values (${finding.rule}, ${finding.subjectType}, ${finding.subjectId}, ${finding.subjectLabel}, ${finding.value},
      ${finding.threshold}, ${tx.json({ measured: finding.measured, condition: finding.condition })})
    returning id`;
  const alarmId = alarm!.id;
  const label = ALARM_RULE_LABELS[finding.rule];
  const done: string[] = [];
  const actions: Record<string, unknown> = {};

  // MCPs sperren: bei MCP-Regeln dieser MCP, bei der Login-Regel alle aktiven MCPs der Person.
  let locked: { id: string; name: string; user_id: string }[] = [];
  if (rule.actions.includes("lock") && finding.rule !== "source_red") {
    locked = await tx<{ id: string; name: string; user_id: string }[]>`
      update mcps set status = 'disabled', auto_disabled_rule = ${finding.rule}, auto_disabled_at = now(),
        auto_disabled_alarm_id = ${alarmId}
      where status = 'active' and ${finding.mcpId ? tx`id = ${finding.mcpId}` : tx`user_id = ${finding.userId}`}
      returning id, name, user_id`;
    for (const mcp of locked) {
      await appendAuditTx(tx, {
        category: "system",
        action: "mcp.disabled",
        actorLabel: `System (Regel „${label}“)`,
        targetType: "mcp",
        targetId: mcp.id,
        details: { mcp: mcp.name, user: finding.userLabel, automatic: true, rule: finding.rule, alarmId },
      });
    }
    actions.lock = { mcps: locked.map((mcp) => mcp.name) };
    if (locked.length > 0) done.push(locked.length === 1 ? `MCP „${locked[0]!.name}“ gesperrt` : `${locked.length} MCPs gesperrt`);
    else done.push("keine aktiven MCPs zum Sperren");
  }

  // Aufgabe: bei der Aktion und bei jeder Sperre.
  let taskId: string | null = null;
  if (rule.actions.includes("task") || locked.length > 0) {
    const details: TaskDetails = {
      value: finding.value,
      threshold: finding.threshold,
      condition: finding.condition,
      measured: finding.measured,
      windowFrom: new Date(now.getTime() - finding.windowMinutes * 60_000).toISOString(),
      windowTo: now.toISOString(),
      userId: finding.userId,
      userLabel: finding.userLabel,
      mcpId: finding.mcpId,
      mcpName: finding.mcpName,
      sourceId: finding.sourceId,
      sourceName: finding.sourceName,
      lockedMcpIds: locked.map((mcp) => mcp.id),
    };
    const task = await openOrRetrigger(tx, {
      alarmId,
      rule: finding.rule,
      subjectType: finding.subjectType,
      subjectId: finding.subjectId,
      title: `${label}: ${finding.subjectLabel}`,
      details,
    });
    taskId = task.id;
    actions.task = { id: task.id, created: task.created };
    done.push(task.created ? "Aufgabe angelegt" : "offene Aufgabe vermerkt „erneut ausgelöst“");
    await appendAuditTx(tx, {
      category: "system",
      action: task.created ? "task.created" : "task.retriggered",
      actorLabel: "System",
      targetType: "task",
      targetId: task.id,
      details: { rule: finding.rule, subject: finding.subjectLabel },
    });
  }

  // Benachrichtigungen.
  const settings = await getNotificationView(tx);
  const adminList = await admins(tx);
  const emailTargets = [...new Set([...adminList.map((admin) => admin.email), ...(settings.collectAddress ? [settings.collectAddress] : [])])];
  const wantsEmail = rule.actions.includes("email");
  const link = deps.publicUrl ? `${deps.publicUrl}${taskId ? "/aufgaben" : "/protokoll"}` : null;
  const subject = `[Data Town] Alarm: ${label}`;
  const actionText = [...(wantsEmail ? ["E-Mail"] : []), ...(rule.actions.includes("sms") ? ["SMS"] : []), ...done].join(", ");
  const body = [
    "Data Town hat einen Alarm ausgelöst.",
    "",
    `Regel: ${label}`,
    `Zeitpunkt: ${formatTime(now, tz)}`,
    `Betroffen: ${finding.subjectLabel}`,
    `Gemessen: ${finding.measured}`,
    `Schwelle: ${finding.condition}`,
    `Aktionen: ${actionText}`,
    "",
    link ? `Details nach der Anmeldung: ${link}` : `Details nach der Anmeldung in Data Town unter „${taskId ? "Aufgaben" : "Protokoll"}“.`,
    "",
    "Diese Mail enthält bewusst keine Inhalte, Objektnamen oder Parameter.",
  ].join("\n");

  const mailed = new Set<string>();
  if (wantsEmail) {
    if (settings.email.configured) {
      for (const to of emailTargets) {
        await enqueue(tx, { channel: "email", purpose: "alarm", recipient: to, subject, body, alarmId });
        mailed.add(to.toLowerCase());
      }
      actions.email = { status: "queued", recipients: emailTargets.length };
    } else {
      actions.email = { status: "not_configured", message: "nicht gesendet: kein E-Mail-Versand eingerichtet" };
    }
  }

  if (rule.actions.includes("sms")) {
    const smsText = `Data Town: Alarm „${smsLabel(finding.rule)}“${finding.sourceName ? `: Quelle ${finding.sourceName}` : ""}. Details in der App.`;
    const fallbackTo: string[] = [];
    let sent = 0;
    let capped = false;
    if (settings.sms.configured) {
      let today = await smsSentToday(tx);
      for (const admin of adminList) {
        if (!admin.phone) {
          fallbackTo.push(admin.email);
          continue;
        }
        if (today >= SMS_PER_DAY) {
          capped = true;
          fallbackTo.push(admin.email);
          continue;
        }
        await enqueue(tx, {
          channel: "sms",
          purpose: "alarm",
          recipient: admin.phone,
          body: smsText,
          alarmId,
          fallback: mailed.has(admin.email.toLowerCase()) || !settings.email.configured ? null : { email: admin.email, subject, body },
        });
        today++;
        sent++;
      }
    } else {
      fallbackTo.push(...adminList.map((admin) => admin.email));
    }
    const fallbackMails = fallbackTo.filter((to) => !mailed.has(to.toLowerCase()));
    if (fallbackMails.length > 0 && settings.email.configured) {
      const note = capped ? "SMS-Tageslimit erreicht" : settings.sms.configured ? "keine Handynummer hinterlegt" : "kein SMS-Konto eingerichtet";
      for (const to of fallbackMails) {
        await enqueue(tx, { channel: "email", purpose: "alarm", recipient: to, subject, body: `${body}\n\n(Statt SMS: ${note}.)`, alarmId });
        mailed.add(to.toLowerCase());
      }
    }
    actions.sms = {
      status: settings.sms.configured ? "queued" : "not_configured",
      sent,
      fallbackEmail: fallbackMails.length,
      ...(capped ? { capped: true } : {}),
      ...(fallbackMails.length > 0 && !settings.email.configured ? { message: "nicht gesendet: weder SMS noch E-Mail eingerichtet" } : {}),
    };
  }

  // Die betroffene Person erfährt von der Sperre.
  if (locked.length > 0) {
    const owners = [...new Set(locked.map((mcp) => mcp.user_id))];
    const people = await tx<{ id: string; email: string; active: boolean }[]>`select id, email, active from users where id = any(${owners}::uuid[])`;
    let notified = 0;
    if (settings.email.configured) {
      for (const person of people.filter((entry) => entry.active)) {
        const names = locked.filter((mcp) => mcp.user_id === person.id).map((mcp) => `„${mcp.name}“`);
        await enqueue(tx, {
          channel: "email",
          purpose: "lock_notice",
          recipient: person.email,
          subject: names.length === 1 ? "[Data Town] Ihr MCP wurde gesperrt" : "[Data Town] Ihre MCPs wurden gesperrt",
          body: [
            `${names.length === 1 ? `Ihr MCP ${names[0]} wurde` : `Ihre MCPs ${names.join(", ")} wurden`} durch die Regel „${label}“ automatisch gesperrt. Ein Admin prüft das.`,
            "",
            finding.rule === "failed_logins"
              ? "Grund: mehrere fehlgeschlagene Anmeldungen mit Ihrem Konto. Wenn Sie das nicht waren, melden Sie sich bitte bei einem Admin."
              : `Grund: ${finding.measured}.`,
            "",
            "Ihre KI-Clients bleiben verbunden und funktionieren wieder, sobald ein Admin den MCP freigibt.",
          ].join("\n"),
          alarmId,
        });
        notified++;
      }
    }
    actions.lockNotice = settings.email.configured ? { recipients: notified } : { status: "not_configured" };
  }

  await appendAuditTx(tx, {
    category: "system",
    action: "alarm.triggered",
    actorLabel: "System",
    targetType: finding.subjectType,
    targetId: finding.subjectId,
    details: {
      alarmId,
      rule: finding.rule,
      ruleLabel: label,
      subject: finding.subjectLabel,
      value: finding.value,
      threshold: finding.threshold,
      measured: finding.measured,
      condition: finding.condition,
      actions,
      actionLabels: rule.actions.map((action) => ALARM_ACTION_LABELS[action]),
    },
  });
  await tx`update alarms set details = details || ${tx.json({ actions } as unknown as postgres.JSONValue)} where id = ${alarmId}`;
  deps.logger.warn({ rule: finding.rule, subject: finding.subjectLabel, value: finding.value }, "Alarm ausgelöst");
}

async function allClear(deps: AlarmDeps, tx: Tx, rule: AlarmRule, source: SourceState): Promise<void> {
  const tz = await timezone(tx);
  const [alarm] = await tx<{ id: string }[]>`
    insert into alarms (rule, kind, subject_type, subject_id, subject_label, details)
    values ('source_red', 'all_clear', 'source', ${source.id}, ${`Quelle „${source.name}“`}, ${tx.json({ health: source.health_status })})
    returning id`;
  const settings = await getNotificationView(tx);
  let recipients = 0;
  if ((rule.actions.includes("email") || rule.actions.includes("sms")) && settings.email.configured) {
    const targets = [...new Set([...(await admins(tx)).map((admin) => admin.email), ...(settings.collectAddress ? [settings.collectAddress] : [])])];
    for (const to of targets) {
      await enqueue(tx, {
        channel: "email",
        purpose: "all_clear",
        recipient: to,
        subject: `[Data Town] Entwarnung: ${source.name}`,
        body: [
          `Die Quelle „${source.name}“ steht wieder auf ${source.health_status === "green" ? "🟢" : "🟡"}.`,
          `Zeitpunkt: ${formatTime(new Date(), tz)}`,
          "",
          deps.publicUrl ? `Zustand in der App: ${deps.publicUrl}/?quelle=${source.id}` : "Den Zustand zeigt das Quellen-Popup in Data Town.",
        ].join("\n"),
        alarmId: alarm!.id,
      });
      recipients++;
    }
  }
  await appendAuditTx(tx, {
    category: "system",
    action: "alarm.all_clear",
    actorLabel: "System",
    targetType: "source",
    targetId: source.id,
    details: { alarmId: alarm!.id, rule: "source_red", subject: `Quelle „${source.name}“`, health: source.health_status, recipients },
  });
}
