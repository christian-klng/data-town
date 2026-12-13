import type { AnySql } from "../auth/users.js";

/**
 * Not-Aus (KONZEPT.md, Abschnitt 11): global, pro Quelle, pro Mitarbeiter.
 * - Geprüft wird bei jeder MCP-Anfrage direkt in der Datenbank, ohne Zwischenspeicher.
 * - Standard ist pausieren; wahlweise werden zusätzlich alle Verbindungen im Geltungsbereich getrennt.
 * - Auslösen darf jeder Admin ohne Begründung, Aufheben jeder Admin mit Begründung. Die Geschichte bleibt erhalten.
 */

export type StopScope = "global" | "source" | "user";

export interface EmergencyStop {
  id: string;
  scope: StopScope;
  sourceId: string | null;
  userId: string | null;
  /** Name der Quelle oder Person, fürs Anzeigen. */
  targetLabel: string | null;
  startedAt: string;
  startedBy: string | null;
  startedByLabel: string;
  startReason: string | null;
  revokedConnections: number;
  endedAt: string | null;
  endedByLabel: string | null;
  endReason: string | null;
}

interface StopRow {
  id: string;
  scope: StopScope;
  source_id: string | null;
  user_id: string | null;
  target_label: string | null;
  started_at: Date;
  started_by: string | null;
  started_by_label: string;
  start_reason: string | null;
  revoked_connections: number;
  ended_at: Date | null;
  ended_by_label: string | null;
  end_reason: string | null;
}

function toStop(row: StopRow): EmergencyStop {
  return {
    id: row.id,
    scope: row.scope,
    sourceId: row.source_id,
    userId: row.user_id,
    targetLabel: row.target_label,
    startedAt: row.started_at.toISOString(),
    startedBy: row.started_by,
    startedByLabel: row.started_by_label,
    startReason: row.start_reason,
    revokedConnections: row.revoked_connections,
    endedAt: row.ended_at?.toISOString() ?? null,
    endedByLabel: row.ended_by_label,
    endReason: row.end_reason,
  };
}

const STOP_SELECT = (sql: AnySql) => sql`
  select e.*, coalesce(s.name, u.display_name, u.email) as target_label
  from emergency_stops e left join sources s on s.id = e.source_id left join users u on u.id = e.user_id`;

/** Alle aktiven Not-Aus. Wenige Zeilen, deshalb bei jeder Anfrage frisch gelesen. */
export async function activeStops(sql: AnySql): Promise<EmergencyStop[]> {
  const rows = await sql<StopRow[]>`${STOP_SELECT(sql)} where e.ended_at is null order by e.started_at`;
  return rows.map(toStop);
}

export async function stopHistory(sql: AnySql, limit = 50): Promise<EmergencyStop[]> {
  const rows = await sql<StopRow[]>`${STOP_SELECT(sql)} order by e.started_at desc limit ${limit}`;
  return rows.map(toStop);
}

export async function getStop(sql: AnySql, id: string): Promise<EmergencyStop | null> {
  const [row] = await sql<StopRow[]>`${STOP_SELECT(sql)} where e.id = ${id}`;
  return row ? toStop(row) : null;
}

/** Der Not-Aus, der eine Person als Ganzes stoppt: global vor persönlich. */
export function stopForUser(stops: EmergencyStop[], userId: string): EmergencyStop | null {
  return stops.find((stop) => stop.scope === "global") ?? stops.find((stop) => stop.scope === "user" && stop.userId === userId) ?? null;
}

export function stoppedSourceIds(stops: EmergencyStop[]): Set<string> {
  return new Set(stops.filter((stop) => stop.scope === "source" && stop.sourceId).map((stop) => stop.sourceId!));
}

export async function isSourceStopped(sql: AnySql, sourceId: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }[]>`
    select true as ok from emergency_stops where ended_at is null and scope = 'source' and source_id = ${sourceId}`;
  return Boolean(row);
}

export class StopConflict extends Error {}

/**
 * Löst einen Not-Aus aus. Mit revokeConnections werden alle Verbindungen im Geltungsbereich getrennt
 * (global: alle, Person: ihre). Bei einer Quelle gibt es das nicht, weil Verbindungen zu MCPs gehören, nicht zu Quellen.
 */
export async function startStop(
  tx: AnySql,
  input: {
    scope: StopScope;
    sourceId?: string | null;
    userId?: string | null;
    by: { id: string; label: string };
    reason?: string | null;
    revokeConnections?: boolean;
  },
): Promise<EmergencyStop> {
  const sourceId = input.scope === "source" ? (input.sourceId ?? null) : null;
  const userId = input.scope === "user" ? (input.userId ?? null) : null;
  const [existing] = await tx<{ id: string }[]>`
    select id from emergency_stops
    where ended_at is null and scope = ${input.scope}
      and source_id is not distinct from ${sourceId}::uuid and user_id is not distinct from ${userId}::uuid`;
  if (existing) throw new StopConflict("Dieser Not-Aus ist schon aktiv.");

  let revoked = 0;
  if (input.revokeConnections && input.scope !== "source") {
    const grants = await tx<{ id: string }[]>`
      update oauth_grants set revoked_at = now()
      where revoked_at is null and (${input.scope} = 'global' or user_id = ${userId}::uuid)
      returning id`;
    revoked = grants.length;
    if (revoked) {
      const ids = grants.map((grant) => grant.id);
      await tx`delete from oauth_tokens where grant_id = any(${ids}::uuid[])`;
      await tx`delete from oauth_codes where grant_id = any(${ids}::uuid[])`;
    }
  }
  const [row] = await tx<{ id: string }[]>`
    insert into emergency_stops (scope, source_id, user_id, started_by, started_by_label, start_reason, revoked_connections)
    values (${input.scope}, ${sourceId}, ${userId}, ${input.by.id}, ${input.by.label}, ${input.reason?.trim() || null}, ${revoked})
    returning id`;
  return (await getStop(tx, row!.id))!;
}

/** Hebt einen Not-Aus auf. Die Begründung ist Pflicht. */
export async function endStop(
  tx: AnySql,
  id: string,
  input: { by: { id: string; label: string }; reason: string },
): Promise<EmergencyStop | null> {
  const [row] = await tx<{ id: string }[]>`
    update emergency_stops set ended_at = now(), ended_by = ${input.by.id}, ended_by_label = ${input.by.label},
      end_reason = ${input.reason.trim()}
    where id = ${id} and ended_at is null
    returning id`;
  return row ? getStop(tx, row.id) : null;
}

export const STOP_MESSAGE = "Zugriff durch Not-Aus gestoppt. Bitte wenden Sie sich an einen Admin.";
