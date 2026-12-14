import { appendAudit } from "../audit/audit.js";
import type { AnySql } from "../auth/users.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { sendMail } from "./mailer.js";
import { getSmsConfig, getSmtpConfig } from "./settings.js";
import { createSmsProvider } from "./sms.js";

/**
 * Postausgang (KONZEPT.md, Abschnitt 9): Alle Mails und SMS gehen über eine Warteschlange in der Datenbank, die der
 * Worker abarbeitet. 3 Versuche (sofort, nach 1 und nach 5 Minuten), danach gescheitert mit Grund im Log.
 * Scheitert eine SMS endgültig, geht stattdessen eine E-Mail raus. Nach dem letzten Versuch wird der Text geleert.
 */

export type Channel = "email" | "sms";
export type Purpose = "alarm" | "all_clear" | "lock_notice" | "invite" | "test" | "reviewer";

export interface OutboxItem {
  channel: Channel;
  purpose: Purpose;
  recipient: string;
  subject?: string | null;
  body: string;
  alarmId?: string | null;
  fallback?: { email: string; subject: string; body: string } | null;
}

export const MAX_ATTEMPTS = 3;
/** Wartezeit vor dem 2. und 3. Versuch. */
const RETRY_MINUTES = [1, 5];

export async function enqueue(sql: AnySql, item: OutboxItem): Promise<void> {
  await sql`
    insert into outbox (channel, purpose, recipient, subject, body, alarm_id, fallback_email, fallback_body)
    values (${item.channel}, ${item.purpose}, ${item.recipient}, ${item.fallback?.subject ?? item.subject ?? null}, ${item.body},
      ${item.alarmId ?? null}, ${item.fallback?.email ?? null}, ${item.fallback?.body ?? null})`;
}

/** SMS, die heute (Zeitzone der Instanz) schon in den Postausgang gingen: für die Kostenbremse. */
export async function smsSentToday(sql: AnySql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from outbox
    where channel = 'sms' and created_at >= (
      date_trunc('day', now() at time zone (select timezone from rule_settings)) at time zone (select timezone from rule_settings))`;
  return row?.count ?? 0;
}

interface OutboxRow {
  id: string;
  channel: Channel;
  purpose: Purpose;
  recipient: string;
  subject: string | null;
  body: string;
  alarm_id: string | null;
  fallback_email: string | null;
  fallback_body: string | null;
  attempts: number;
}

export interface OutboxDeps {
  sql: Sql;
  vault: Vault;
  logger: Logger;
  fetch?: typeof fetch;
}

/** Verschickt alles, was fällig ist. Liefert die Zahl der verschickten Nachrichten. */
export async function processOutbox(deps: OutboxDeps): Promise<{ sent: number; failed: number }> {
  const { sql } = deps;
  // Nach einem Absturz mitten im Versand: wieder freigeben.
  await sql`update outbox set status = 'pending' where status = 'sending' and next_attempt_at < now() - interval '10 minutes'`;
  let sent = 0;
  let failed = 0;
  for (;;) {
    const rows = await sql<OutboxRow[]>`
      update outbox set status = 'sending'
      where id in (
        select id from outbox where status = 'pending' and next_attempt_at <= now()
        order by created_at limit 20 for update skip locked)
      returning id, channel, purpose, recipient, subject, body, alarm_id, fallback_email, fallback_body, attempts`;
    if (rows.length === 0) break;
    const smtp = await getSmtpConfig(sql, deps.vault);
    const sms = await getSmsConfig(sql, deps.vault);
    for (const row of rows) {
      const attempts = row.attempts + 1;
      try {
        if (row.channel === "email") {
          if (!smtp) throw new PermanentError("nicht gesendet: kein E-Mail-Versand eingerichtet");
          await sendMail(smtp, { to: row.recipient, subject: row.subject ?? "Data Town", text: row.body });
        } else {
          if (!sms) throw new PermanentError("nicht gesendet: kein SMS-Konto eingerichtet");
          await createSmsProvider(sms, deps.fetch).send(row.recipient, row.body);
        }
        await sql`update outbox set status = 'sent', attempts = ${attempts}, sent_at = now(), body = '', fallback_body = null, last_error = null where id = ${row.id}`;
        sent++;
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        const final = error instanceof PermanentError || attempts >= MAX_ATTEMPTS;
        if (!final) {
          const minutes = RETRY_MINUTES[attempts - 1] ?? 5;
          await sql`
            update outbox set status = 'pending', attempts = ${attempts}, last_error = ${message},
              next_attempt_at = now() + make_interval(mins => ${minutes})
            where id = ${row.id}`;
          continue;
        }
        failed++;
        await sql`update outbox set status = 'failed', attempts = ${attempts}, last_error = ${message}, body = '', fallback_body = null where id = ${row.id}`;
        const fallback = row.channel === "sms" && row.fallback_email && row.fallback_body;
        await appendAudit(sql, {
          category: "system",
          action: "notification.failed",
          actorLabel: "System",
          targetType: row.alarm_id ? "alarm" : null,
          targetId: row.alarm_id,
          details: {
            channel: row.channel,
            purpose: row.purpose,
            recipient: row.recipient,
            attempts,
            error: message,
            ...(fallback ? { fallback: "email" } : {}),
          },
        });
        deps.logger.warn({ channel: row.channel, purpose: row.purpose, error: message }, "Benachrichtigung gescheitert");
        if (fallback) {
          await enqueue(sql, {
            channel: "email",
            purpose: row.purpose,
            recipient: row.fallback_email!,
            subject: row.subject ?? "Data Town",
            body: `${row.fallback_body}\n\n(Diese Nachricht sollte als SMS kommen: ${message}.)`,
            alarmId: row.alarm_id,
          });
        }
      }
    }
  }
  return { sent, failed };
}

/** Fehler, bei dem ein weiterer Versuch nichts bringt (z.B. nichts eingerichtet). */
class PermanentError extends Error {}

/** Aufräumen: Einträge des Postausgangs nach 30 Tagen löschen. */
export async function purgeOutbox(sql: AnySql): Promise<void> {
  await sql`delete from outbox where status in ('sent', 'failed') and created_at < now() - interval '30 days'`;
}
