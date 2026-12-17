import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { levelAllows, type ActionLevel, type Classification, type SourceKind } from "../connectors/types.js";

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
  /** Nicht selbst vergeben, sondern von einem Elternobjekt geerbt (nur in erweiterten Listen, siehe expandGrants). */
  inherited?: boolean;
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

/**
 * Was eine Person auf einem Objekt bekommen kann: Einstufung, Schreibziel, Einstellung der Quelle und Grenze des
 * Bereichs (Admin-Ebene). Mehr als der Bereich erlaubt ist „nicht möglich“.
 */
export function objectCapabilities(
  object: { classification: Classification; missingSince: string | null; metadata: Record<string, unknown>; kind: string },
  source: { kind: SourceKind; accessLevel: ActionLevel },
  area: { level: ActionLevel | null } = { level: source.accessLevel },
): Capabilities {
  const readReason = object.missingSince
    ? "in der Quelle verschwunden"
    : object.classification === "unclassified"
      ? "erst einstufen"
      : object.classification === "blocked"
        ? "gesperrt, für die KI unsichtbar"
        : !area.level
          ? "im Bereich nicht erlaubt"
          : null;
  const canRead = readReason === null;
  const targetProblem = connectorFor(source.kind).writeTargetProblem?.(object) ?? null;
  const writeReason = !canRead
    ? readReason
    : targetProblem
      ? targetProblem
      : !levelAllows(source.accessLevel, "draft")
        ? "Quelle nur lesend"
        : !area.level || !levelAllows(area.level, "draft")
          ? "Bereich nur lesend"
          : null;
  const canWrite = writeReason === null;
  const executeReason = !canWrite
    ? writeReason
    : !levelAllows(source.accessLevel, "execute")
      ? "Quelle erlaubt kein Ausführen"
      : !area.level || !levelAllows(area.level, "execute")
        ? "Bereich erlaubt kein Ausführen"
        : null;
  return { canRead, canWrite, canExecute: executeReason === null, readReason, writeReason, executeReason };
}

export function grantLevelOf(grant: { read: boolean; write: boolean; execute: boolean } | null | undefined): ActionLevel | null {
  if (!grant) return null;
  return grant.execute ? "execute" : grant.write ? "draft" : grant.read ? "read" : null;
}

/**
 * Stufe, die ein Objekt von seinen Elternobjekten erbt (nächstes Elternobjekt mit eigener Zeile), oder null.
 * Ein Recht auf einen Ordner gilt für alles darunter (KONZEPT.md, Abschnitt 8).
 */
export async function inheritedLevel(sql: AnySql, userId: string, objectId: string): Promise<ActionLevel | null> {
  const [row] = await sql<{ can_read: boolean; can_write: boolean; can_execute: boolean }[]>`
    with recursive up as (
      select parent_id as id, 1 as depth from source_objects where id = ${objectId}
      union all
      select o.parent_id, up.depth + 1 from up join source_objects o on o.id = up.id
      where up.id is not null and up.depth < 50
    )
    select g.can_read, g.can_write, g.can_execute
    from up join user_object_grants g on g.object_id = up.id and g.user_id = ${userId}
    order by up.depth limit 1`;
  return row ? grantLevelOf({ read: row.can_read, write: row.can_write, execute: row.can_execute }) : null;
}

/**
 * Ergänzt die vergebenen Rechte um die geerbten: Jedes Unterobjekt ohne eigene Zeile bekommt die Stufe des nächsten
 * Elternobjekts mit Zeile, markiert als inherited. Zeilen ohne jedes Recht (Ausnahme „kein Recht“) bleiben stehen.
 */
export function expandGrants(grants: Grant[], objects: { id: string; parentId: string | null; ownerUserId: string | null }[]): Grant[] {
  const children = new Map<string, string[]>();
  for (const object of objects) {
    if (object.parentId) children.set(object.parentId, [...(children.get(object.parentId) ?? []), object.id]);
  }
  const owners = new Map(objects.map((object) => [object.id, object.ownerUserId]));
  const own = new Map(grants.map((grant) => [`${grant.userId}:${grant.objectId}`, grant]));
  const result = [...grants];
  const visit = (grant: Grant, objectId: string, depth: number) => {
    if (depth > 50) return;
    for (const childId of children.get(objectId) ?? []) {
      if (own.has(`${grant.userId}:${childId}`)) continue;
      const owner = owners.get(childId);
      if (owner && owner !== grant.userId) continue;
      const inherited: Grant = { ...grant, objectId: childId, inherited: true };
      result.push(inherited);
      visit(grant, childId, depth + 1);
    }
  };
  for (const grant of grants) if (grant.read) visit(grant, grant.objectId, 0);
  return result;
}

/**
 * Setzt ein Recht. Höhere Stufen schließen die niedrigeren ein. Liefert den vorherigen eigenen Stand.
 * - level = null: kein Recht. Erbt das Objekt ein Recht von oben, bleibt eine Zeile ohne Recht als Ausnahme.
 * - level = "inherit": die eigene Zeile entfällt, es gilt wieder das Recht des Elternobjekts.
 */
export async function setGrant(
  tx: AnySql,
  input: { userId: string; objectId: string; level: ActionLevel | null | "inherit"; grantedBy: string; selfGranted: boolean },
): Promise<ActionLevel | null> {
  const [before] = await tx<{ can_read: boolean; can_write: boolean; can_execute: boolean }[]>`
    select can_read, can_write, can_execute from user_object_grants
    where user_id = ${input.userId} and object_id = ${input.objectId} for update`;
  const level = input.level;
  const fromParent = level === null ? await inheritedLevel(tx, input.userId, input.objectId) : null;
  if (level === "inherit" || (level === null && !fromParent)) {
    await tx`delete from user_object_grants where user_id = ${input.userId} and object_id = ${input.objectId}`;
  } else if (level === null) {
    await tx`
      insert into user_object_grants (user_id, object_id, can_read, can_write, can_execute, granted_by, self_granted)
      values (${input.userId}, ${input.objectId}, false, false, false, ${input.grantedBy}, false)
      on conflict (user_id, object_id) do update set
        can_read = false, can_write = false, can_execute = false, granted_by = excluded.granted_by, granted_at = now(),
        self_granted = false`;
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
