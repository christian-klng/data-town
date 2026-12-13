import type postgres from "postgres";
import { credentialAccess, encryptCredentials, forgetCachedTokens } from "../access/credentials.js";
import { appendAudit } from "../audit/audit.js";
import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import {
  RELEASABLE,
  worstStatus,
  type Classification,
  type ConnectorContext,
  type HealthCheck,
  type ActionLevel,
  type HealthStatus,
  type SourceInfo,
  type SourceKind,
  type SourceObject,
} from "../connectors/types.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";

/** Datenquellen, ihre Objekte (Struktur) und die Einstufung. Synchronisierung und Gesundheitsprüfung in einem Lauf. */

export interface SourceDeps {
  sql: Sql;
  vault: Vault;
  logger: Logger;
  /** Für Tests austauschbar. */
  fetch?: typeof fetch;
}

export interface Source {
  id: string;
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
  healthStatus: HealthStatus | "unknown";
  healthChecks: HealthCheck[];
  healthCheckedAt: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  createdAt: string;
  /** Globale Ebene: was die Quelle hergibt. */
  accessLevel: ActionLevel;
  /** ⚡ angefragt, wartet auf eine zweite Person. */
  pendingAccessLevel: ActionLevel | null;
  pendingAccessRequestedBy: string | null;
  pendingAccessRequestedByLabel: string | null;
  accessWithoutSecondPerson: boolean;
  /** Anzahl der vorhandenen Objekte je Einstufung (ohne verschwundene). */
  counts: Record<Classification, number>;
  missingCount: number;
}

interface SourceRow {
  id: string;
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
  health_status: HealthStatus | "unknown";
  health_checks: HealthCheck[];
  health_checked_at: Date | null;
  last_sync_at: Date | null;
  last_sync_error: string | null;
  created_at: Date;
  access_level: ActionLevel;
  pending_access_level: ActionLevel | null;
  pending_access_requested_by: string | null;
  pending_access_requested_by_label: string | null;
  access_without_second_person: boolean;
  counts: Partial<Record<Classification, number>> | null;
  missing_count: number | null;
}

function toSource(row: SourceRow): Source {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    config: row.config,
    healthStatus: row.health_status,
    healthChecks: row.health_checks,
    healthCheckedAt: row.health_checked_at?.toISOString() ?? null,
    lastSyncAt: row.last_sync_at?.toISOString() ?? null,
    lastSyncError: row.last_sync_error,
    createdAt: row.created_at.toISOString(),
    accessLevel: row.access_level,
    pendingAccessLevel: row.pending_access_level,
    pendingAccessRequestedBy: row.pending_access_requested_by,
    pendingAccessRequestedByLabel: row.pending_access_requested_by_label,
    accessWithoutSecondPerson: row.access_without_second_person,
    counts: { unclassified: 0, public: 0, internal: 0, personal: 0, blocked: 0, ...(row.counts ?? {}) },
    missingCount: row.missing_count ?? 0,
  };
}

const SOURCE_SELECT = (sql: AnySql) => sql`
  select s.id, s.kind, s.name, s.config, s.health_status, s.health_checks, s.health_checked_at, s.last_sync_at,
    s.last_sync_error, s.created_at, s.access_level, s.pending_access_level, s.pending_access_requested_by,
    (select coalesce(u.display_name, u.email) from users u where u.id = s.pending_access_requested_by)
      as pending_access_requested_by_label,
    s.access_without_second_person,
    (select jsonb_object_agg(classification, n) from (
       select classification, count(*)::int as n from source_objects
       where source_id = s.id and missing_since is null group by classification) c) as counts,
    (select count(*)::int from source_objects where source_id = s.id and missing_since is not null) as missing_count
  from sources s`;

export async function listSources(sql: AnySql): Promise<Source[]> {
  const rows = await sql<SourceRow[]>`${SOURCE_SELECT(sql)} order by lower(s.name)`;
  return rows.map(toSource);
}

export async function getSource(sql: AnySql, id: string): Promise<Source | null> {
  const [row] = await sql<SourceRow[]>`${SOURCE_SELECT(sql)} where s.id = ${id}`;
  return row ? toSource(row) : null;
}

export async function createSource(
  tx: AnySql,
  vault: Vault,
  input: {
    id?: string;
    kind: SourceKind;
    name: string;
    config: Record<string, unknown>;
    credentials: unknown;
    accessLevel?: ActionLevel;
  },
): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into sources (id, kind, name, config, credentials_enc, access_level)
    values (coalesce(${input.id ?? null}::uuid, gen_random_uuid()), ${input.kind}, ${input.name},
      ${tx.json(input.config as postgres.JSONValue)}, ${encryptCredentials(vault, input.credentials)},
      ${input.accessLevel ?? "read"})
    returning id`;
  return row!.id;
}

export async function deleteSource(tx: AnySql, id: string): Promise<void> {
  forgetCachedTokens(id);
  await tx`delete from sources where id = ${id}`;
}

// ---- Objekte und Einstufung --------------------------------------------------------------------------------

interface ObjectRow {
  id: string;
  source_id: string;
  external_id: string;
  kind: string;
  name: string;
  metadata: Record<string, unknown>;
  classification: Classification;
  missing_since: Date | null;
  first_seen_at: Date;
  classified_at: Date | null;
}

export interface SourceObjectDetails extends SourceObject {
  firstSeenAt: string;
  classifiedAt: string | null;
}

function toObject(row: ObjectRow): SourceObjectDetails {
  return {
    id: row.id,
    sourceId: row.source_id,
    externalId: row.external_id,
    kind: row.kind,
    name: row.name,
    metadata: row.metadata,
    classification: row.classification,
    missingSince: row.missing_since?.toISOString() ?? null,
    firstSeenAt: row.first_seen_at.toISOString(),
    classifiedAt: row.classified_at?.toISOString() ?? null,
  };
}

export async function listObjects(sql: AnySql, sourceId: string): Promise<SourceObjectDetails[]> {
  const rows = await sql<ObjectRow[]>`
    select * from source_objects where source_id = ${sourceId}
    order by missing_since is not null, classification <> 'unclassified', lower(name)`;
  return rows.map(toObject);
}

/** Objekte, die MCPs sehen dürfen: eingestuft als 🟢 ⚪ 🟡, in der Quelle noch vorhanden. */
export async function releasedObjects(sql: AnySql, kind?: SourceKind): Promise<SourceObject[]> {
  const rows = await sql<ObjectRow[]>`
    select o.* from source_objects o join sources s on s.id = o.source_id
    where o.classification in ${sql(RELEASABLE as Classification[])}
      and o.missing_since is null
      and (${kind ?? null}::text is null or s.kind = ${kind ?? null}::text)
    order by lower(o.name)`;
  return rows.map(toObject);
}

/** Objekt per Name (ohne Rücksicht auf Groß- und Kleinschreibung), egal wie eingestuft. Für Pipeline und Log. */
export async function findObjectByName(sql: AnySql, kind: SourceKind, name: string): Promise<SourceObject | null> {
  const rows = await sql<ObjectRow[]>`
    select o.* from source_objects o join sources s on s.id = o.source_id
    where s.kind = ${kind} and lower(o.name) = lower(${name.trim()})
    order by o.missing_since is not null, o.last_seen_at desc
    limit 1`;
  return rows[0] ? toObject(rows[0]) : null;
}

/** Stuft Objekte ein. Liefert die tatsächlich geänderten, für das Log. */
export async function classifyObjects(
  tx: AnySql,
  input: { ids: string[]; classification: Classification; userId: string },
): Promise<{ id: string; name: string; sourceId: string; from: Classification }[]> {
  if (input.ids.length === 0) return [];
  return tx<{ id: string; name: string; sourceId: string; from: Classification }[]>`
    update source_objects o set classification = ${input.classification}, classified_at = now(),
      classified_by = ${input.userId}
    from source_objects old
    where o.id = old.id and o.id in ${tx(input.ids)} and old.classification <> ${input.classification}
    returning o.id, o.name, o.source_id as "sourceId", old.classification as "from"`;
}

// ---- Connector-Zugang ----------------------------------------------------------------------------------------

export function connectorContext(deps: SourceDeps, source: SourceInfo): ConnectorContext {
  return {
    source,
    credentials: credentialAccess(deps.sql, deps.vault, source.id),
    fetch: deps.fetch ?? fetch,
    logger: deps.logger,
  };
}

export async function sourceInfo(sql: AnySql, id: string): Promise<SourceInfo | null> {
  const [row] = await sql<SourceInfo[]>`
    select id, kind, name, config, access_level as "accessLevel" from sources where id = ${id}`;
  return row ?? null;
}

// ---- Synchronisierung und Gesundheitsprüfung -------------------------------------------------------------------

export const SYNC_INTERVAL_MINUTES = 60;
/** Ein Lauf, der länger hängt, gilt danach als abgebrochen. */
const SYNC_STALE_MINUTES = 10;

export interface SyncResult {
  status: "done" | "running";
  health?: HealthStatus;
  total?: number;
  added?: string[];
  missing?: string[];
  reappeared?: string[];
  error?: string | null;
}

/**
 * Synchronisiert die Struktur einer Quelle und prüft ihre Gesundheit.
 * - Neue Objekte: ⬜ nicht eingestuft, also gesperrt.
 * - Verschwundene Objekte: markiert, nicht gelöscht.
 * Ins Log kommt ein Eintrag nur, wenn sich etwas geändert hat.
 */
export async function syncSource(
  deps: SourceDeps,
  sourceId: string,
  actor: { userId: string | null; label: string },
): Promise<SyncResult> {
  const { sql } = deps;
  const claimed = await sql`
    update sources set sync_started_at = now()
    where id = ${sourceId}
      and (sync_started_at is null or sync_started_at < now() - make_interval(mins => ${SYNC_STALE_MINUTES}))
    returning id`;
  if (claimed.count === 0) return { status: "running" };

  try {
    const source = await sourceInfo(sql, sourceId);
    if (!source) return { status: "done", error: "Quelle nicht gefunden." };
    const [before] = await sql<{ health_status: string }[]>`select health_status from sources where id = ${sourceId}`;
    const connector = connectorFor(source.kind);
    const ctx = connectorContext(deps, source);

    let checks: HealthCheck[];
    try {
      checks = await connector.healthCheck(ctx);
    } catch (error) {
      checks = [{ id: "check", label: "Prüfung", status: "red", message: errorMessage(error) }];
    }
    const health = worstStatus(checks);
    const accessOk = !checks.some((check) => check.id === "access" && check.status === "red");

    let syncError: string | null = null;
    let added: string[] = [];
    let missing: string[] = [];
    let reappeared: string[] = [];
    let total = 0;
    if (accessOk && connector.listObjects) {
      try {
        const discovered = await connector.listObjects(ctx);
        total = discovered.length;
        ({ added, missing, reappeared } = await sql.begin(async (tx) => {
          const existing = await tx<{ external_id: string; missing_since: Date | null; name: string }[]>`
            select external_id, missing_since, name from source_objects where source_id = ${sourceId}`;
          const known = new Map(existing.map((row) => [row.external_id, row]));
          const seen = new Set<string>();
          const result = { added: [] as string[], missing: [] as string[], reappeared: [] as string[] };
          for (const object of discovered) {
            seen.add(object.externalId);
            const previous = known.get(object.externalId);
            if (!previous) result.added.push(object.name);
            else if (previous.missing_since) result.reappeared.push(object.name);
            await tx`
              insert into source_objects (source_id, external_id, kind, name, metadata)
              values (${sourceId}, ${object.externalId}, ${object.kind}, ${object.name},
                ${tx.json(object.metadata as postgres.JSONValue)})
              on conflict (source_id, external_id) do update set
                kind = excluded.kind, name = excluded.name, metadata = excluded.metadata,
                last_seen_at = now(), missing_since = null`;
          }
          for (const row of existing) {
            if (!seen.has(row.external_id) && !row.missing_since) result.missing.push(row.name);
          }
          if (result.missing.length) {
            await tx`
              update source_objects set missing_since = now()
              where source_id = ${sourceId} and missing_since is null
                and external_id not in ${tx([...seen].length ? [...seen] : [""])}`;
          }
          return result;
        }));
      } catch (error) {
        syncError = errorMessage(error);
      }
    } else if (!accessOk) {
      syncError = "Kein gültiger Zugang, Struktur nicht abgeglichen.";
    }

    await sql`
      update sources set health_status = ${health}, health_checks = ${sql.json(checks as unknown as postgres.JSONValue)},
        health_checked_at = now(), last_sync_at = now(), last_sync_error = ${syncError}
      where id = ${sourceId}`;

    const healthChanged = before?.health_status !== health;
    if (added.length || missing.length || reappeared.length || healthChanged || (syncError && actor.userId)) {
      await appendAudit(sql, {
        category: actor.userId ? "admin" : "system",
        action: "source.synced",
        actorUserId: actor.userId,
        actorLabel: actor.label,
        targetType: "source",
        targetId: sourceId,
        details: {
          source: source.name,
          added,
          missing,
          reappeared,
          ...(healthChanged ? { health: { from: before?.health_status ?? "unknown", to: health } } : {}),
          ...(syncError ? { error: syncError } : {}),
        },
      });
    }
    if (added.length) deps.logger.info({ source: source.name, added: added.length }, "Neue Objekte, bitte einstufen");
    return { status: "done", health, total, added, missing, reappeared, error: syncError };
  } finally {
    await sql`update sources set sync_started_at = null where id = ${sourceId}`;
  }
}

/** Für den Worker: alle Quellen, deren letzte Synchronisierung länger als das Intervall her ist. */
export async function syncDueSources(deps: SourceDeps): Promise<void> {
  // Eine Quelle im Not-Aus wird nicht kontaktiert, auch nicht für Synchronisierung und Gesundheitsprüfung.
  const due = await deps.sql<{ id: string }[]>`
    select id from sources s
    where (last_sync_at is null or last_sync_at < now() - make_interval(mins => ${SYNC_INTERVAL_MINUTES}))
      and not exists (
        select 1 from emergency_stops e where e.ended_at is null and e.scope = 'source' and e.source_id = s.id)`;
  for (const { id } of due) {
    try {
      await syncSource(deps, id, { userId: null, label: "System" });
    } catch (error) {
      deps.logger.error({ err: error, sourceId: id }, "Synchronisierung fehlgeschlagen");
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
