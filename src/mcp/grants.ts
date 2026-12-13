import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { levelAllows, RELEASABLE, type ActionLevel, type Classification, type SourceKind } from "../connectors/types.js";

/**
 * Rechte pro Person auf Objekte (Mitarbeiter-Ebene). Standardmäßig gesperrt: Was hier nicht steht, sieht kein MCP
 * der Person. Wirksam ist ein Recht nur zusammen mit der Einstufung (global) und der Vorlage des MCP.
 *
 * Regeln: Jede Stufe setzt die vorige voraus (ohne Lesen kein Schreiben, ohne Schreiben kein Ausführen).
 * Vergeben lässt sich nur, was die Quelle hergibt.
 */

export interface Grant {
  userId: string;
  objectId: string;
  read: boolean;
  write: boolean;
  execute: boolean;
  grantedAt: string;
  grantedByLabel: string | null;
  selfGranted: boolean;
}

interface GrantRow {
  user_id: string;
  object_id: string;
  can_read: boolean;
  can_write: boolean;
  can_execute: boolean;
  granted_at: Date;
  granted_by_label: string | null;
  self_granted: boolean;
}

function toGrant(row: GrantRow): Grant {
  return {
    userId: row.user_id,
    objectId: row.object_id,
    read: row.can_read,
    write: row.can_write,
    execute: row.can_execute,
    grantedAt: row.granted_at.toISOString(),
    grantedByLabel: row.granted_by_label,
    selfGranted: row.self_granted,
  };
}

export async function listGrants(sql: AnySql, filter: { userId?: string; sourceId?: string } = {}): Promise<Grant[]> {
  const rows = await sql<GrantRow[]>`
    select g.user_id, g.object_id, g.can_read, g.can_write, g.can_execute, g.granted_at, g.self_granted,
      coalesce(b.display_name, b.email) as granted_by_label
    from user_object_grants g
      join source_objects o on o.id = g.object_id
      left join users b on b.id = g.granted_by
    where (${filter.userId ?? null}::uuid is null or g.user_id = ${filter.userId ?? null}::uuid)
      and (${filter.sourceId ?? null}::uuid is null or o.source_id = ${filter.sourceId ?? null}::uuid)`;
  return rows.map(toGrant);
}

export async function getGrant(sql: AnySql, userId: string, objectId: string): Promise<Grant | null> {
  const [grant] = (await listGrants(sql, { userId })).filter((candidate) => candidate.objectId === objectId);
  return grant ?? null;
}

export interface Capabilities {
  canRead: boolean;
  canWrite: boolean;
  canExecute: boolean;
  /** Warum eine Stufe nicht möglich ist, für den Tooltip am Schalter. */
  readReason: string | null;
  writeReason: string | null;
  executeReason: string | null;
}

/** Was die Quelle für ein Objekt hergibt: Einstufung, Schreibziel und Einstellung der Quelle (globale Ebene). */
export function objectCapabilities(
  object: { classification: Classification; missingSince: string | null; metadata: Record<string, unknown> },
  source: { kind: SourceKind; accessLevel: ActionLevel },
): Capabilities {
  const readReason = object.missingSince
    ? "in der Quelle verschwunden"
    : object.classification === "unclassified"
      ? "erst einstufen"
      : object.classification === "blocked"
        ? "gesperrt, für die KI unsichtbar"
        : null;
  const canRead = RELEASABLE.includes(object.classification) && !object.missingSince;
  const targetProblem = connectorFor(source.kind).writeTargetProblem?.(object) ?? null;
  const writeReason = !canRead
    ? readReason
    : targetProblem
      ? targetProblem
      : !levelAllows(source.accessLevel, "draft")
        ? "Quelle nur lesend"
        : null;
  const canWrite = writeReason === null;
  const executeReason = !canWrite ? writeReason : !levelAllows(source.accessLevel, "execute") ? "Quelle erlaubt kein Ausführen" : null;
  return { canRead, canWrite, canExecute: executeReason === null, readReason, writeReason, executeReason };
}

export function grantLevelOf(grant: { read: boolean; write: boolean; execute: boolean } | null | undefined): ActionLevel | null {
  if (!grant) return null;
  return grant.execute ? "execute" : grant.write ? "draft" : grant.read ? "read" : null;
}

/** Setzt ein Recht. level = null löscht es. Höhere Stufen schließen die niedrigeren ein. Liefert den vorherigen Stand. */
export async function setGrant(
  tx: AnySql,
  input: { userId: string; objectId: string; level: ActionLevel | null; grantedBy: string; selfGranted: boolean },
): Promise<ActionLevel | null> {
  const [before] = await tx<{ can_read: boolean; can_write: boolean; can_execute: boolean }[]>`
    select can_read, can_write, can_execute from user_object_grants
    where user_id = ${input.userId} and object_id = ${input.objectId} for update`;
  const level = input.level;
  if (!level) {
    await tx`delete from user_object_grants where user_id = ${input.userId} and object_id = ${input.objectId}`;
  } else {
    const write = levelAllows(level, "draft");
    const execute = level === "execute";
    await tx`
      insert into user_object_grants (user_id, object_id, can_read, can_write, can_execute, granted_by, self_granted)
      values (${input.userId}, ${input.objectId}, true, ${write}, ${execute}, ${input.grantedBy}, ${input.selfGranted})
      on conflict (user_id, object_id) do update set
        can_read = true, can_write = excluded.can_write, can_execute = excluded.can_execute,
        granted_by = excluded.granted_by, granted_at = now(), self_granted = excluded.self_granted`;
  }
  return before ? grantLevelOf({ read: before.can_read, write: before.can_write, execute: before.can_execute }) : null;
}
