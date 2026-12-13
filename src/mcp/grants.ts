import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { RELEASABLE, type Classification, type SourceKind, type SourceObject } from "../connectors/types.js";
import { releasedObjects } from "../sources/sources.js";

/**
 * Rechte pro Person auf Objekte (Mitarbeiter-Ebene). Standardmäßig gesperrt: Was hier nicht steht, sieht kein MCP
 * der Person. Wirksam ist ein Recht nur zusammen mit der Einstufung (global) und der Vorlage des MCP.
 *
 * Regeln: Schreiben setzt Lesen voraus, ohne Lesen kein Schreiben. Vergeben lässt sich nur, was die Quelle hergibt.
 */

export interface Grant {
  userId: string;
  objectId: string;
  read: boolean;
  write: boolean;
  grantedAt: string;
  grantedByLabel: string | null;
  selfGranted: boolean;
}

interface GrantRow {
  user_id: string;
  object_id: string;
  can_read: boolean;
  can_write: boolean;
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
    grantedAt: row.granted_at.toISOString(),
    grantedByLabel: row.granted_by_label,
    selfGranted: row.self_granted,
  };
}

export async function listGrants(sql: AnySql, filter: { userId?: string; sourceId?: string } = {}): Promise<Grant[]> {
  const rows = await sql<GrantRow[]>`
    select g.user_id, g.object_id, g.can_read, g.can_write, g.granted_at, g.self_granted,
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

/** Was die Quelle für ein Objekt hergibt (Ansicht „Alle“). */
export function objectCapabilities(
  object: { classification: Classification; missingSince: string | null },
  kind: SourceKind,
): { canRead: boolean; canWrite: boolean } {
  const canRead = RELEASABLE.includes(object.classification) && !object.missingSince;
  // ✏️ braucht eine Entwurfs-Aktion im Connector und ein Schreibziel. Beides kommt in M3.
  const canWrite = canRead && connectorFor(kind).actions.some((action) => action.level === "draft");
  return { canRead, canWrite };
}

/** Setzt ein Recht. read = false löscht es. Liefert den vorherigen Stand fürs Log. */
export async function setGrant(
  tx: AnySql,
  input: { userId: string; objectId: string; read: boolean; write: boolean; grantedBy: string; selfGranted: boolean },
): Promise<{ read: boolean; write: boolean }> {
  const [before] = await tx<{ can_read: boolean; can_write: boolean }[]>`
    select can_read, can_write from user_object_grants
    where user_id = ${input.userId} and object_id = ${input.objectId} for update`;
  const read = input.read || input.write;
  const write = read && input.write;
  if (!read) {
    await tx`delete from user_object_grants where user_id = ${input.userId} and object_id = ${input.objectId}`;
  } else {
    await tx`
      insert into user_object_grants (user_id, object_id, can_read, can_write, granted_by, self_granted)
      values (${input.userId}, ${input.objectId}, ${read}, ${write}, ${input.grantedBy}, ${input.selfGranted})
      on conflict (user_id, object_id) do update set
        can_read = excluded.can_read, can_write = excluded.can_write, granted_by = excluded.granted_by,
        granted_at = now(), self_granted = excluded.self_granted`;
  }
  return { read: before?.can_read ?? false, write: before?.can_write ?? false };
}

/** Objekte, die ein MCP dieser Person sehen darf: freigegeben (Einstufung) und der Person zum Lesen gegeben. */
export async function visibleObjects(sql: AnySql, kind: SourceKind, userId: string): Promise<SourceObject[]> {
  const granted = new Set(
    (await sql<{ object_id: string }[]>`
      select object_id from user_object_grants where user_id = ${userId} and can_read`).map((row) => row.object_id),
  );
  return (await releasedObjects(sql, kind)).filter((object) => granted.has(object.id));
}

export async function hasReadGrant(sql: AnySql, userId: string, objectId: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    select true as ok from user_object_grants where user_id = ${userId} and object_id = ${objectId} and can_read`;
  return Boolean(row);
}
