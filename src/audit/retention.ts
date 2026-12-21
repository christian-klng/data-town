import type { AnySql } from "../auth/users.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { appendAuditTx, AUDIT_LOCK_ID, MONTH_DELETED_ACTION } from "./audit.js";

/**
 * Löschfrist des Logs (KONZEPT.md, Abschnitt 10, „Löschfrist im Detail“):
 * - Frist in Tagen (31 bis 730, Standard 90), gelöscht wird monatsweise: Ein Monat (UTC) geht ganz, sobald sein
 *   letzter Tag länger als die Frist zurückliegt. Ein Eintrag bleibt also mindestens die Frist und höchstens etwa
 *   einen Monat länger.
 * - Vor dem Entfernen schreibt der Job einen Vermerk mit Anzahl und dem Prüfwert, an den der erste verbliebene
 *   Eintrag anschließt. Entfernt wird über audit_log_drop_month(), die Frist und Vermerk selbst prüft.
 * - Mit gelöscht werden Alarme, erledigte Aufgaben und beendete Not-Aus-Einträge, die älter als die Frist sind, und
 *   Objekte, die seit mehr als der Frist aus ihrer Quelle verschwunden sind.
 */

export const RETENTION_MIN_DAYS = 31;
export const RETENTION_MAX_DAYS = 730;

export interface RetentionView {
  days: number;
  updatedAt: string;
  updatedByLabel: string | null;
  approvedByLabel: string | null;
  withoutReviewer: boolean;
  pending: { days: number; byUserId: string | null; byLabel: string | null; at: string; reason: string | null } | null;
  lastRunAt: string | null;
  /** Ältester vorhandener Eintrag. */
  oldestEntryAt: string | null;
}

interface RetentionRow {
  days: number;
  updated_at: Date;
  updated_by_label: string | null;
  approved_by_label: string | null;
  without_reviewer: boolean;
  pending_days: number | null;
  pending_by: string | null;
  pending_by_label: string | null;
  pending_at: Date | null;
  pending_reason: string | null;
  last_run_at: Date | null;
}

export async function getRetention(sql: AnySql): Promise<RetentionView> {
  const [row] = await sql<RetentionRow[]>`select * from audit_retention`;
  const [oldest] = await sql<{ at: Date }[]>`select at from audit_log order by id asc limit 1`;
  const r = row!;
  return {
    days: r.days,
    updatedAt: r.updated_at.toISOString(),
    updatedByLabel: r.updated_by_label,
    approvedByLabel: r.approved_by_label,
    withoutReviewer: r.without_reviewer,
    pending:
      r.pending_days !== null && r.pending_at
        ? { days: r.pending_days, byUserId: r.pending_by, byLabel: r.pending_by_label, at: r.pending_at.toISOString(), reason: r.pending_reason }
        : null,
    lastRunAt: r.last_run_at?.toISOString() ?? null,
    oldestEntryAt: oldest?.at.toISOString() ?? null,
  };
}

/** Erster Tag des Monats (UTC), `offset` Monate nach dem Monat von `date`. */
function monthStart(date: Date, offset = 0): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
}

/** Legt die Abschnitte für diesen und die nächsten zwei Monate an. */
export async function ensureAuditPartitions(sql: AnySql, now = new Date()): Promise<void> {
  for (const offset of [0, 1, 2]) {
    await sql`select audit_log_ensure_month(${monthStart(now, offset)})`;
  }
}

interface Partition {
  name: string;
  month: string;
  end: Date;
}

async function listPartitions(sql: AnySql): Promise<Partition[]> {
  const rows = await sql<{ name: string }[]>`
    select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'audit_log'::regclass order by c.relname`;
  const partitions: Partition[] = [];
  for (const { name } of rows) {
    const match = /^audit_log_(\d{4})_(\d{2})$/.exec(name);
    if (!match) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    partitions.push({ name, month: `${match[1]}-${match[2]}`, end: new Date(Date.UTC(year, month, 1)) });
  }
  return partitions;
}

export interface RetentionResult {
  deletedMonths: string[];
  deletedEntries: number;
  deletedAlarms: number;
  deletedTasks: number;
  deletedStops: number;
  deletedObjects: number;
}

/**
 * Entfernt Objekte, die vor dem Stichtag aus ihrer Quelle verschwunden sind, mit Einstufung und Rechten darauf. Bis
 * dahin bleiben sie, damit ein gesperrter Ordner gesperrt bleibt, wenn er wieder auftaucht. Unterobjekte gehen mit dem
 * Elternobjekt (on delete cascade), deshalb bleibt es, solange eines darunter noch nicht fällig ist.
 */
async function deleteMissingObjects(sql: Sql, cutoff: Date): Promise<number> {
  return sql.begin(async (tx) => {
    const gone = await tx<{ id: string }[]>`
      with recursive needed as (
        select id, parent_id from source_objects where missing_since is null or missing_since >= ${cutoff}
        union
        select p.id, p.parent_id from source_objects p join needed n on p.id = n.parent_id
      )
      delete from source_objects where missing_since < ${cutoff} and id not in (select id from needed)
      returning id`;
    if (gone.length === 0) return 0;
    // Die Bereiche eines MCP stehen als JSON am MCP, dort räumt die Datenbank nicht selbst auf.
    const ids = gone.map((row) => row.id);
    await tx`update mcps set object_levels = object_levels - ${ids}::text[] where object_levels ?| ${ids}::text[]`;
    await tx`
      update mcps set pending_change = jsonb_set(pending_change, '{objectLevels}', (pending_change -> 'objectLevels') - ${ids}::text[])
      where pending_change -> 'objectLevels' ?| ${ids}::text[]`;
    return ids.length;
  });
}

/** Entfernt alle fälligen Monate (älteste zuerst) und die übrigen Daten älter als die Frist. */
export async function runRetention(deps: { sql: Sql; logger?: Logger; now?: Date }): Promise<RetentionResult> {
  const { sql } = deps;
  const now = deps.now ?? new Date();
  await ensureAuditPartitions(sql, now);
  const [setting] = await sql<{ days: number }[]>`select days from audit_retention`;
  const days = setting!.days;
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const result: RetentionResult = { deletedMonths: [], deletedEntries: 0, deletedAlarms: 0, deletedTasks: 0, deletedStops: 0, deletedObjects: 0 };

  for (const partition of await listPartitions(sql)) {
    // Monate der Reihe nach: Der erste, der noch nicht fällig ist, beendet den Lauf.
    if (partition.end.getTime() > cutoff.getTime()) break;
    const entries = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${AUDIT_LOCK_ID})`;
      const [count] = await tx<{ n: number }[]>`select count(*)::int as n from ${tx(partition.name)}`;
      // Prüfwert, an den der erste Eintrag nach diesem Monat anschließt (gibt es keinen, der letzte überhaupt).
      const [next] = await tx<{ prev_hash: string }[]>`
        select prev_hash from audit_log where at >= ${partition.end} order by id asc limit 1`;
      const [last] = await tx<{ hash: string }[]>`select hash from audit_log order by id desc limit 1`;
      const lastHash = next?.prev_hash ?? last?.hash ?? null;
      await appendAuditTx(tx, {
        category: "system",
        action: MONTH_DELETED_ACTION,
        actorLabel: "System",
        details: { month: partition.month, entries: count!.n, retentionDays: days, lastHash },
      });
      await tx`select audit_log_drop_month(${partition.month})`;
      return count!.n;
    });
    result.deletedMonths.push(partition.month);
    result.deletedEntries += entries;
    deps.logger?.info({ month: partition.month, entries }, "Monat des Protokolls nach Löschfrist gelöscht");
  }

  // Übrige Daten mit derselben Frist. Offene Aufgaben und ein laufender Not-Aus bleiben immer.
  const tasks = await sql`delete from tasks where status = 'done' and done_at < ${cutoff}`;
  const alarms = await sql`delete from alarms where triggered_at < ${cutoff}`;
  const stops = await sql`delete from emergency_stops where ended_at is not null and ended_at < ${cutoff}`;
  result.deletedTasks = tasks.count;
  result.deletedAlarms = alarms.count;
  result.deletedStops = stops.count;
  result.deletedObjects = await deleteMissingObjects(sql, cutoff);
  await sql`update audit_retention set last_run_at = ${now}`;
  return result;
}

/** Läuft der Job jetzt? Einmal täglich nachts (02 bis 05 Uhr in der Zeitzone der Instanz), spätestens nach 36 Stunden. */
export async function retentionDue(sql: AnySql, now = new Date()): Promise<boolean> {
  const [row] = await sql<{ last_run_at: Date | null; hour: number }[]>`
    select r.last_run_at, extract(hour from ${now}::timestamptz at time zone s.timezone)::int as hour
    from audit_retention r, rule_settings s`;
  if (!row) return false;
  const last = row.last_run_at?.getTime() ?? 0;
  const since = now.getTime() - last;
  if (since > 36 * 3_600_000) return true;
  return row.hour >= 2 && row.hour < 5 && since > 20 * 3_600_000;
}
