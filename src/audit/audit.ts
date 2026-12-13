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
const AUDIT_LOCK_ID = 7_412_002;

type AnySql = Sql | postgres.TransactionSql;

/** Schreibt einen Eintrag in einer eigenen Transaktion. */
export async function appendAudit(sql: Sql, entry: AuditEntryInput): Promise<void> {
  await sql.begin((tx) => appendAuditTx(tx, entry));
}

/** Schreibt einen Eintrag innerhalb einer bestehenden Transaktion, z.B. zusammen mit der Änderung selbst. */
export async function appendAuditTx(tx: postgres.TransactionSql, entry: AuditEntryInput): Promise<void> {
  await tx`select pg_advisory_xact_lock(${AUDIT_LOCK_ID})`;
  const [last] = await tx<{ hash: string }[]>`select hash from audit_log order by id desc limit 1`;
  const prevHash = last?.hash ?? GENESIS_HASH;
  const at = new Date();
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

interface AuditRow {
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

function toEntry(row: AuditRow): AuditEntry {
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
  } = {},
): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const subject = options.subjectId ?? null;
  const rows = await sql<AuditRow[]>`
    select * from audit_log
    where (${options.beforeId ?? null}::bigint is null or id < ${options.beforeId ?? null}::bigint)
      and (${options.category ?? null}::text is null or category = ${options.category ?? null}::text)
      and (${subject}::text is null or target_id = ${subject}::text or actor_user_id::text = ${subject}::text)
      and (${options.from ?? null}::timestamptz is null or at >= ${options.from ?? null}::timestamptz)
      and (${options.to ?? null}::timestamptz is null or at <= ${options.to ?? null}::timestamptz)
    order by id desc
    limit ${limit}`;
  return rows.map(toEntry);
}

export interface ChainCheck {
  ok: boolean;
  checked: number;
  /** Erster Eintrag, an dem die Kette nicht stimmt. */
  brokenAtId: number | null;
}

/** Prüft die gesamte Hash-Kette von vorne. */
export async function verifyAuditChain(sql: AnySql): Promise<ChainCheck> {
  let prevHash = GENESIS_HASH;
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
        return { ok: false, checked, brokenAtId: entry.id };
      }
      prevHash = row.hash;
      checked++;
      lastId = entry.id;
    }
  }
  return { ok: true, checked, brokenAtId: null };
}

function computeHash(prevHash: string, record: Record<string, unknown>): string {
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
