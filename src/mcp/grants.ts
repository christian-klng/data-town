import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { LEVEL_RANK, levelAllows, RELEASABLE, type ActionLevel, type Classification, type SourceKind } from "../connectors/types.js";
import { globalLevelFor, type AccessMode } from "../shared/access.js";
import { classificationReason, loadAreaLimits, minLevel } from "./limits.js";

/**
 * Rechte pro Person (Mitarbeiter-Ebene). Pro Quelle gilt ein Zugriff: „Wie global“ (Standard, die Rechte der Quelle),
 * „Angepasst“ (einzelne Rechte auf Objekte; was dort nicht steht, sieht kein MCP der Person) oder „Kein Zugriff“.
 * Wirksam ist ein Recht nur zusammen mit der Einstufung (global) und der Vorlage des MCP.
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

/** Einzelne Rechte aus Quellen, in denen die Person „Angepasst“ hat. Die übrigen ruhen und fehlen hier. */
export async function listGrants(sql: AnySql, filter: { userId?: string; sourceId?: string } = {}): Promise<Grant[]> {
  const rows = await sql<GrantRow[]>`
    select g.user_id, g.object_id, g.can_read, g.can_write, g.can_execute, g.granted_at, g.self_granted,
      coalesce(b.display_name, b.email) as granted_by_label
    from user_object_grants g
      join source_objects o on o.id = g.object_id
      join user_source_access a on a.user_id = g.user_id and a.source_id = o.source_id and a.mode = 'custom'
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
    : (classificationReason(object.classification) ?? (area.level ? null : "im Bereich nicht erlaubt"));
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
export function expandGrants(grants: Grant[], objects: { id: string; parentId: string | null }[]): Grant[] {
  const children = new Map<string, string[]>();
  for (const object of objects) {
    if (object.parentId) children.set(object.parentId, [...(children.get(object.parentId) ?? []), object.id]);
  }
  const own = new Map(grants.map((grant) => [`${grant.userId}:${grant.objectId}`, grant]));
  const result = [...grants];
  const visit = (grant: Grant, objectId: string, depth: number) => {
    if (depth > 50) return;
    for (const childId of children.get(objectId) ?? []) {
      if (own.has(`${grant.userId}:${childId}`)) continue;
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

// ---- Zugriff pro Person und Quelle ---------------------------------------------------------------------------

export interface SourceAccess {
  userId: string;
  sourceId: string;
  mode: AccessMode;
}

/** Gespeicherte Einstellungen. Fehlt eine, gilt „Wie global“. */
export async function listSourceAccess(sql: AnySql, filter: { userId?: string } = {}): Promise<SourceAccess[]> {
  return sql<SourceAccess[]>`
    select user_id as "userId", source_id as "sourceId", mode from user_source_access
    where ${filter.userId ?? null}::uuid is null or user_id = ${filter.userId ?? null}::uuid`;
}

export async function accessModeOf(sql: AnySql, userId: string, sourceId: string): Promise<AccessMode> {
  const [row] = await sql<{ mode: AccessMode }[]>`
    select mode from user_source_access where user_id = ${userId} and source_id = ${sourceId}`;
  return row?.mode ?? "global";
}

/** Nachschlagen des Zugriffs, mit „Wie global“ als Standard. */
export function accessLookup(entries: SourceAccess[]): (userId: string, sourceId: string) => AccessMode {
  const modes = new Map(entries.map((entry) => [`${entry.userId}:${entry.sourceId}`, entry.mode]));
  return (userId, sourceId) => modes.get(`${userId}:${sourceId}`) ?? "global";
}

/** Stufe der Person pro Objekt einer Quelle, höchstens bis zur Grenze des Bereichs. Ohne Eintrag: nichts. */
async function personLevels(tx: AnySql, userId: string, sourceId: string): Promise<Map<string, ActionLevel>> {
  const mode = await accessModeOf(tx, userId, sourceId);
  const result = new Map<string, ActionLevel>();
  if (mode === "none") return result;
  const limits = await loadAreaLimits(tx, [sourceId]);
  const objects = await tx<{ id: string; parentId: string | null; ownerUserId: string | null }[]>`
    select id, parent_id as "parentId", owner_user_id as "ownerUserId" from source_objects where source_id = ${sourceId}`;
  const own =
    mode === "custom"
      ? new Map(expandGrants(await listGrants(tx, { userId, sourceId }), objects).map((grant) => [grant.objectId, grantLevelOf(grant)]))
      : null;
  for (const object of objects) {
    const limit = limits.get(object.id)?.level ?? null;
    const level = own ? minLevel(own.get(object.id) ?? null, limit) : globalLevelFor(object, limit, userId);
    if (level) result.set(object.id, level);
  }
  return result;
}

/**
 * Setzt den Zugriff einer Person auf eine Quelle. Einzelne Rechte bleiben gespeichert und gelten wieder, sobald
 * „Angepasst“ gewählt wird. Gibt es beim Wechsel von „Wie global“ noch keine, werden die Rechte der Quelle für alles
 * Freigegebene übernommen, damit die Person nichts verliert und der Admin nur noch abwählt.
 */
export async function setSourceAccess(
  tx: AnySql,
  input: { userId: string; sourceId: string; mode: AccessMode; setBy: string },
): Promise<{ from: AccessMode; expands: boolean }> {
  // Eine Änderung nach der anderen, sonst übernehmen zwei gleichzeitige Wechsel doppelt.
  await tx`select 1 from users where id = ${input.userId} for update`;
  const from = await accessModeOf(tx, input.userId, input.sourceId);
  if (from === input.mode) return { from, expands: false };
  const before = await personLevels(tx, input.userId, input.sourceId);
  if (from === "global" && input.mode === "custom") await copyGlobal(tx, input, before);
  await tx`
    insert into user_source_access (user_id, source_id, mode, set_by) values (${input.userId}, ${input.sourceId}, ${input.mode}, ${input.setBy})
    on conflict (user_id, source_id) do update set mode = excluded.mode, set_by = excluded.set_by, set_at = now(), self_granted = false`;
  const after = await personLevels(tx, input.userId, input.sourceId);
  // „Kein Zugriff“ → „Wie global“ erweitert immer, auch wenn die Quelle noch leer ist: Neues käme sonst ungeprüft dazu.
  const expands =
    (from === "none" && input.mode === "global") ||
    [...after].some(([id, level]) => LEVEL_RANK[level] > (before.has(id) ? LEVEL_RANK[before.get(id)!] : 0));
  return { from, expands };
}

async function copyGlobal(tx: AnySql, input: { userId: string; sourceId: string; setBy: string }, levels: Map<string, ActionLevel>): Promise<void> {
  const objects = await tx<{ id: string; parent_id: string | null; classification: Classification; has_grants: boolean }[]>`
    select o.id, o.parent_id, o.classification,
      exists (select 1 from user_object_grants g join source_objects x on x.id = g.object_id
        where g.user_id = ${input.userId} and x.source_id = ${input.sourceId}) as has_grants
    from source_objects o where o.source_id = ${input.sourceId}`;
  if (objects[0]?.has_grants) return;
  const wanted = new Map(objects.map((object) => [object.id, RELEASABLE.includes(object.classification) ? (levels.get(object.id) ?? null) : null]));
  // Nur Zeilen, die von dem abweichen, was das Objekt vom Elternobjekt erbt.
  const rows = objects
    .map((object) => ({ id: object.id, level: wanted.get(object.id) ?? null, inherited: object.parent_id ? (wanted.get(object.parent_id) ?? null) : null }))
    .filter((row) => row.level !== row.inherited);
  if (rows.length === 0) return;
  await tx`
    insert into user_object_grants (user_id, object_id, can_read, can_write, can_execute, granted_by)
    select ${input.userId}::uuid, id, level <> 'none', level in ('draft', 'execute'), level = 'execute', ${input.setBy}::uuid
    from unnest(${rows.map((row) => row.id)}::uuid[], ${rows.map((row) => row.level ?? "none")}::text[]) as t (id, level)`;
}
