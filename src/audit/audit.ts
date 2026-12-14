import { createHash } from "node:crypto";
import type postgres from "postgres";
import type { Sql } from "../db/client.js";

/**
 * Audit-Log: Logins in die App, alle Änderungen durch Admins und jeder MCP-Aufruf (ohne Inhalte der Ergebnisse).
 *
 * - Nur erweiterbar: Ein Trigger in der Datenbank verhindert Ändern und Löschen.
 * - Hash-Kette: Jeder Eintrag enthält den Hash des vorherigen. verifyAuditChain() erkennt Lücken und Änderungen.
 * - Inhalte von Geheimnissen (Passwörter, Secrets, Tokens) gehören nie in details.
 */

export type AuditCategory = "login" | "admin" | "system" | "mcp";

export interface AuditEntryInput {
  category: AuditCategory;
  action: string;
  actorUserId?: string | null;
  actorLabel: string;
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, unknown>;
}

export interface AuditEntry {
  id: number;
  at: string;
  category: AuditCategory;
  action: string;
  actorUserId: string | null;
  actorLabel: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
  hash: string;
}

const GENESIS_HASH = "0".repeat(64);
/** Fester Schlüssel für die Sperre, damit gleichzeitige Einträge die Kette nicht verzweigen. */
export const AUDIT_LOCK_ID = 7_412_002;
/** Vermerk, den der Löschfrist-Job vor dem Entfernen eines Monats schreibt (KONZEPT.md, Abschnitt 10). */
export const MONTH_DELETED_ACTION = "audit.month_deleted";

type AnySql = Sql | postgres.TransactionSql;

/** Schreibt einen Eintrag in einer eigenen Transaktion. */
export async function appendAudit(sql: Sql, entry: AuditEntryInput): Promise<void> {
  await sql.begin((tx) => appendAuditTx(tx, entry));
}

/** Schreibt einen Eintrag innerhalb einer bestehenden Transaktion, z.B. zusammen mit der Änderung selbst. */
export async function appendAuditTx(tx: postgres.TransactionSql, entry: AuditEntryInput): Promise<void> {
  await tx`select pg_advisory_xact_lock(${AUDIT_LOCK_ID})`;
  const at = new Date();
  // Monatsabschnitt anlegen, falls er fehlt (der Worker legt sie sonst im Voraus an).
  await tx`select audit_log_ensure_month(${at})`;
  const [last] = await tx<{ hash: string }[]>`select hash from audit_log order by id desc limit 1`;
  const prevHash = last?.hash ?? GENESIS_HASH;
  const record = {
    at: at.toISOString(),
    category: entry.category,
    action: entry.action,
    actorUserId: entry.actorUserId ?? null,
    actorLabel: entry.actorLabel,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    details: entry.details ?? {},
  };
  const hash = computeHash(prevHash, record);
  await tx`
    insert into audit_log
      (at, category, action, actor_user_id, actor_label, target_type, target_id, details, prev_hash, hash)
    values
      (${at}, ${record.category}, ${record.action}, ${record.actorUserId}, ${record.actorLabel},
       ${record.targetType}, ${record.targetId}, ${tx.json(record.details as postgres.JSONValue)}, ${prevHash}, ${hash})`;
}

export interface AuditRow {
  id: string;
  at: Date;
  category: AuditCategory;
  action: string;
  actor_user_id: string | null;
  actor_label: string;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

export function toEntry(row: AuditRow): AuditEntry {
  return {
    id: Number(row.id),
    at: row.at.toISOString(),
    category: row.category,
    action: row.action,
    actorUserId: row.actor_user_id,
    actorLabel: row.actor_label,
    targetType: row.target_type,
    targetId: row.target_id,
    details: row.details,
    hash: row.hash,
  };
}

/** Neueste Einträge zuerst, seitenweise über beforeId. */
export async function listAudit(
  sql: AnySql,
  options: {
    limit?: number;
    beforeId?: number;
    category?: AuditCategory;
    /** Nur Einträge zu diesem Ziel (z.B. ein MCP) oder von dieser Person. */
    subjectId?: string;
    from?: Date;
    to?: Date;
    /** „Mein Protokoll“: nur, was diese Person betrifft (siehe PersonScope). */
    person?: PersonScope;
    categories?: AuditCategory[];
  } = {},
): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = await sql<AuditRow[]>`
    select * from audit_log
    where (${options.beforeId ?? null}::bigint is null or id < ${options.beforeId ?? null}::bigint)
      and ${auditWhere(sql, options)}
    order by id desc
    limit ${limit}`;
  return rows.map(toEntry);
}

export interface AuditFilter {
  category?: AuditCategory;
  categories?: AuditCategory[];
  subjectId?: string;
  from?: Date;
  to?: Date;
  person?: PersonScope;
}

/**
 * Was eine Person in „Mein Protokoll“ sieht (KONZEPT.md, Abschnitt 10): eigene Anmeldungen und Handlungen,
 * Änderungen an ihrem Konto und ihren Rechten, alles zu ihren MCPs (auch gelöschten), den globalen Not-Aus.
 * Nicht: Einträge zu anderen Personen und interne Systemeinträge.
 */
export interface PersonScope {
  userId: string;
  /** Alle MCPs, die ihr gehören oder gehörten. */
  mcpIds: string[];
}

/** Interne Systemeinträge, die in „Mein Protokoll“ nicht erscheinen. */
const PERSON_HIDDEN_ACTIONS = ["notification.failed", "source.synced", MONTH_DELETED_ACTION, "reviewers.notified"];

export function auditWhere(sql: AnySql, options: AuditFilter): postgres.PendingQuery<postgres.Row[]> {
  const subject = options.subjectId ?? null;
  const person = options.person;
  return sql`
    (${options.category ?? null}::text is null or category = ${options.category ?? null}::text)
    and (${options.categories ?? null}::text[] is null or category = any(${options.categories ?? null}::text[]))
    and (${subject}::text is null or target_id = ${subject}::text or actor_user_id::text = ${subject}::text)
    and (${options.from ?? null}::timestamptz is null or at >= ${options.from ?? null}::timestamptz)
    and (${options.to ?? null}::timestamptz is null or at <= ${options.to ?? null}::timestamptz)
    and ${
      person
        ? sql`(
            actor_user_id = ${person.userId}
            or (target_type = 'user' and target_id = ${person.userId})
            or (target_type = 'mcp' and target_id = any(${person.mcpIds}::text[]))
            or (action in ('emergency.started', 'emergency.ended') and details ->> 'scope' = 'global')
          ) and not (action = any(${PERSON_HIDDEN_ACTIONS}::text[]))`
        : sql`true`
    }`;
}

/** MCPs einer Person, auch gelöschte: aus der Tabelle und aus dem Log. */
export async function personScope(sql: AnySql, userId: string): Promise<PersonScope> {
  const rows = await sql<{ id: string }[]>`
    select id::text as id from mcps where user_id = ${userId}
    union
    select distinct target_id as id from audit_log
    where target_type = 'mcp' and target_id is not null
      -- Eigene MCPs, auch gelöschte: angelegt für die Person, oder die Person hat ihn selbst benutzt.
      -- Nicht: MCPs, die ein Admin oder Prüfer für andere angelegt oder freigegeben hat.
      and (details ->> 'userId' = ${userId}::text or (category = 'mcp' and actor_user_id = ${userId}))`;
  return { userId, mcpIds: rows.map((row) => row.id) };
}

/** Alle Einträge eines Filters, älteste zuerst, in Stücken: für den Export (gestreamt). */
export async function* iterateAudit(sql: AnySql, filter: AuditFilter, chunk = 1000): AsyncGenerator<AuditEntry & { prevHash: string }> {
  let lastId = 0;
  for (;;) {
    const rows = await sql<AuditRow[]>`
      select * from audit_log where id > ${lastId} and ${auditWhere(sql, filter)}
      order by id asc limit ${chunk}`;
    if (rows.length === 0) return;
    for (const row of rows) yield { ...toEntry(row), prevHash: row.prev_hash };
    lastId = Number(rows[rows.length - 1]!.id);
  }
}

export interface ChainCheck {
  ok: boolean;
  checked: number;
  /** Erster Eintrag, an dem die Kette nicht stimmt. */
  brokenAtId: number | null;
  /** Zeitpunkt des ersten geprüften Eintrags, wenn ältere Monate nach der Löschfrist entfernt wurden. */
  since: string | null;
  /** Letzter nach der Löschfrist gelöschter Monat (z.B. „2026-09“). */
  deletedThrough: string | null;
}

/**
 * Prüft die Hash-Kette vom ersten vorhandenen Eintrag an. Wurden Monate nach der Löschfrist entfernt, muss der
 * erste Eintrag an den Prüfwert aus dem neuesten Vermerk „Monat gelöscht“ anschließen. Fehlt ein Monat ohne Vermerk,
 * ist die Kette unterbrochen.
 */
export async function verifyAuditChain(sql: AnySql): Promise<ChainCheck> {
  const [first] = await sql<{ id: string; at: Date; prev_hash: string }[]>`
    select id, at, prev_hash from audit_log order by id asc limit 1`;
  let prevHash = GENESIS_HASH;
  let since: string | null = null;
  let deletedThrough: string | null = null;
  if (first && first.prev_hash !== GENESIS_HASH) {
    const [note] = await sql<{ details: { month?: string; lastHash?: string } }[]>`
      select details from audit_log where action = ${MONTH_DELETED_ACTION} order by id desc limit 1`;
    if (!note?.details.lastHash) return { ok: false, checked: 0, brokenAtId: Number(first.id), since: null, deletedThrough: null };
    prevHash = note.details.lastHash;
    since = first.at.toISOString();
    deletedThrough = note.details.month ?? null;
  }
  let checked = 0;
  let lastId = 0;
  for (;;) {
    const rows = await sql<AuditRow[]>`
      select * from audit_log where id > ${lastId} order by id asc limit 1000`;
    if (rows.length === 0) break;
    for (const row of rows) {
      const entry = toEntry(row);
      const expected = computeHash(prevHash, {
        at: entry.at,
        category: entry.category,
        action: entry.action,
        actorUserId: entry.actorUserId,
        actorLabel: entry.actorLabel,
        targetType: entry.targetType,
        targetId: entry.targetId,
        details: entry.details,
      });
      if (row.prev_hash !== prevHash || row.hash !== expected) {
        return { ok: false, checked, brokenAtId: entry.id, since, deletedThrough };
      }
      prevHash = row.hash;
      checked++;
      lastId = entry.id;
    }
  }
  return { ok: true, checked, brokenAtId: null, since, deletedThrough };
}

export function computeHash(prevHash: string, record: Record<string, unknown>): string {
  return createHash("sha256").update(prevHash).update("\n").update(stableStringify(record)).digest("hex");
}

/** JSON mit sortierten Schlüsseln, damit der Hash nicht von der Reihenfolge abhängt. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
