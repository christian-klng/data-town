import type postgres from "postgres";
import { accountAccess, upsertUserAccount } from "../access/accounts.js";
import { credentialAccess, encryptCredentials, forgetCachedTokens, type SourceOAuth } from "../access/credentials.js";
import { appendAudit, appendAuditTx } from "../audit/audit.js";
import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import {
  RELEASABLE,
  STRICTNESS,
  worstStatus,
  type Classification,
  type ConnectorContext,
  type HealthCheck,
  type ActionLevel,
  type HealthStatus,
  type SourceInfo,
  type SourceKind,
  type SourceObject,
  type StructureChange,
} from "../connectors/types.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { suggestClassification } from "./suggestions.js";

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
  parent_id: string | null;
  classification_inherited: boolean;
  owner_user_id: string | null;
}

export interface SourceObjectDetails extends SourceObject {
  firstSeenAt: string;
  classifiedAt: string | null;
  parentId: string | null;
  ownerUserId: string | null;
  /** Die Stufe kommt vom Elternobjekt (nicht selbst gesetzt). */
  inherited: boolean;
  /** Vorschlag anhand des Namens, wenn er von der Stufe abweicht. */
  suggestion: Classification | null;
  /** Selbst gesetzt und lockerer als das Elternobjekt: Warnung. */
  looserThanParent: boolean;
}

function toObject(row: ObjectRow): SourceObjectDetails {
  const suggestion = suggestClassification(row.name);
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
    parentId: row.parent_id,
    ownerUserId: row.owner_user_id,
    inherited: row.classification_inherited,
    // Ein Vorschlag nur, solange niemand selbst entschieden hat und er strenger ist als die jetzige Stufe.
    suggestion:
      suggestion && (row.classification_inherited || row.classification === "unclassified") && STRICTNESS[suggestion] > STRICTNESS[row.classification]
        ? suggestion
        : null,
    looserThanParent: false,
  };
}

/** Markiert selbst gesetzte Stufen, die lockerer sind als die des Elternobjekts. */
function withWarnings(objects: SourceObjectDetails[]): SourceObjectDetails[] {
  const byId = new Map(objects.map((object) => [object.id, object]));
  for (const object of objects) {
    const parent = object.parentId ? byId.get(object.parentId) : undefined;
    object.looserThanParent = Boolean(
      parent && parent.classification !== "unclassified" && !object.inherited && STRICTNESS[object.classification] < STRICTNESS[parent.classification],
    );
  }
  return objects;
}

/**
 * Objekte einer Quelle. `owner`: "all" (Standard), "shared" = ohne persönliche Postfächer, oder die Kennung
 * einer Person = gemeinsame Objekte und ihre eigenen.
 */
export async function listObjects(sql: AnySql, sourceId: string, owner: "all" | "shared" | { userId: string } = "all"): Promise<SourceObjectDetails[]> {
  const userId = typeof owner === "object" ? owner.userId : null;
  const rows = await sql<ObjectRow[]>`
    select * from source_objects where source_id = ${sourceId}
      and (${owner === "all"} or owner_user_id is null or owner_user_id = ${userId}::uuid)
    order by missing_since is not null, classification <> 'unclassified', lower(name)`;
  return withWarnings(rows.map(toObject));
}

/** Anzahl der persönlichen Postfächer einer Quelle (oberste Objekte, die einer Person gehören). */
export async function personalObjectCount(sql: AnySql, sourceId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from source_objects
    where source_id = ${sourceId} and owner_user_id is not null and parent_id is null and missing_since is null`;
  return row?.count ?? 0;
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
  return (await findObjectCandidates(sql, kind, [name]))[0] ?? null;
}

/**
 * Alle Objekte einer Art mit einem dieser Namen, in der Reihenfolge der Namen (zuerst der genaueste), vorhandene vor
 * verschwundenen. Die Pipeline wählt daraus das erste, auf das die Person ein Recht hat.
 */
export async function findObjectCandidates(sql: AnySql, kind: SourceKind, names: string[]): Promise<SourceObject[]> {
  const wanted = [...new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return [];
  const rows = await sql<ObjectRow[]>`
    select o.* from source_objects o join sources s on s.id = o.source_id
    where s.kind = ${kind} and lower(o.name) in ${sql(wanted)}
    order by o.missing_since is not null, o.last_seen_at desc`;
  const rank = (row: ObjectRow) => wanted.indexOf(row.name.toLowerCase());
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || Number(Boolean(a.row.missing_since)) - Number(Boolean(b.row.missing_since)) || a.index - b.index)
    .map(({ row }) => toObject(row));
}

/**
 * Vererbung der Einstufung (KONZEPT.md, Abschnitt 7): Objekte ohne eigene Stufe übernehmen die ihres
 * Elternobjekts, von oben nach unten. Liefert die Zahl der geänderten Objekte.
 */
export async function propagateClassification(tx: AnySql, sourceId: string): Promise<number> {
  const rows = await tx<{ id: string; parent_id: string | null; classification: Classification; classification_inherited: boolean }[]>`
    select id, parent_id, classification, classification_inherited from source_objects where source_id = ${sourceId}`;
  const children = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    if (!row.parent_id) continue;
    children.set(row.parent_id, [...(children.get(row.parent_id) ?? []), row]);
  }
  const changes = new Map<Classification, string[]>();
  const visit = (parentClass: Classification, parentId: string, depth: number) => {
    if (depth > 50) return;
    for (const child of children.get(parentId) ?? []) {
      let value = child.classification;
      if (child.classification_inherited && child.classification !== parentClass) {
        value = parentClass;
        changes.set(value, [...(changes.get(value) ?? []), child.id]);
      }
      visit(value, child.id, depth + 1);
    }
  };
  for (const row of rows) if (!row.parent_id) visit(row.classification, row.id, 0);
  let changed = 0;
  for (const [classification, ids] of changes) {
    await tx`update source_objects set classification = ${classification} where id in ${tx(ids)}`;
    changed += ids.length;
  }
  return changed;
}

/**
 * Zieht die Objekte einer Quelle nach, wenn ein Werkzeug die Struktur geändert hat (KONZEPT.md, Abschnitt 8,
 * „Nextcloud bearbeiten“), damit Pfade, Rechte und Einstufung bis zur nächsten Synchronisierung stimmen:
 * - move/rename: neuer Pfad für das Objekt und alles darunter. Beim Verschieben bekommt es das Elternobjekt am neuen
 *   Ort und behält seine Einstufung als eigene. Rechte direkt darauf bleiben, geerbte kommen vom neuen Ort.
 * - delete: das Objekt und alles darunter gilt als verschwunden.
 * Pfade werden genau verglichen (wie in der Quelle), nicht mit LIKE, damit % und _ in Namen nichts anrichten.
 */
export async function applyStructureChange(sql: Sql, sourceId: string, change: StructureChange): Promise<void> {
  await sql.begin(async (tx) => {
    if (change.kind === "delete") {
      await tx`
        update source_objects set missing_since = now()
        where source_id = ${sourceId} and missing_since is null
          and (name = ${change.path} or left(name, ${change.path.length + 1}) = ${`${change.path}/`})`;
      return;
    }
    const { from, to } = change;
    const affected = await tx<{ id: string; name: string; classification_inherited: boolean }[]>`
      select id, name, classification_inherited from source_objects
      where source_id = ${sourceId} and (name = ${from} or left(name, ${from.length + 1}) = ${`${from}/`})`;
    for (const row of affected) {
      const name = `${to}${row.name.slice(from.length)}`;
      await tx`
        update source_objects set name = ${name}, metadata = jsonb_set(metadata, '{path}', to_jsonb(${name}::text))
        where id = ${row.id}`;
    }
    const moved = affected.find((row) => row.name === from);
    if (change.kind !== "move" || !moved) return;
    const ids = new Set(affected.map((row) => row.id));
    const candidates = await tx<{ id: string; name: string }[]>`
      select id, name from source_objects where source_id = ${sourceId} and missing_since is null`;
    const parent = candidates
      .filter((row) => !ids.has(row.id) && to.startsWith(`${row.name}/`))
      .sort((a, b) => b.name.length - a.name.length)[0];
    await tx`
      update source_objects set parent_id = ${parent?.id ?? null}, classification_inherited = false
      where id = ${moved.id}`;
    await propagateClassification(tx, sourceId);
  });
}

/**
 * Benennt ein Objekt, dessen Namen der Anbieter nicht nennt (Connector.namedHere), samt den Pfaden darunter. Der Name
 * bleibt in der Konfiguration der Quelle und gilt bei jeder Synchronisierung. false, wenn es den Namen schon gibt.
 */
export async function renameObject(tx: AnySql, object: { sourceId: string; externalId: string; name: string }, to: string): Promise<boolean> {
  const from = object.name;
  const [taken] = await tx`
    select 1 from source_objects
    where source_id = ${object.sourceId} and lower(name) = lower(${to}) and external_id <> ${object.externalId} and missing_since is null`;
  if (taken) return false;
  await tx`
    update sources set config = config || jsonb_build_object('objectNames',
      coalesce(config->'objectNames', '{}'::jsonb) || jsonb_build_object(${object.externalId}::text, ${to}::text))
    where id = ${object.sourceId}`;
  await tx`
    update source_objects set name = ${to}::text || substr(name, ${from.length + 1}::int)
    where source_id = ${object.sourceId}
      and (external_id = ${object.externalId} or left(name, ${from.length + 1}::int) = ${`${from}/`})`;
  return true;
}

/**
 * Stuft Objekte ein. "inherit" setzt ein Unterobjekt auf die Stufe seines Elternobjekts zurück. Liefert die
 * tatsächlich geänderten Objekte für das Log und rechnet die Vererbung darunter neu.
 */
export async function classifyObjects(
  tx: AnySql,
  input: { ids: string[]; classification: Classification | "inherit"; userId: string },
): Promise<{ id: string; name: string; sourceId: string; from: Classification; to: Classification; ownerUserId: string | null; inherited: boolean }[]> {
  if (input.ids.length === 0) return [];
  const before = await tx<{ id: string; name: string; source_id: string; classification: Classification; classification_inherited: boolean; owner_user_id: string | null; parent_id: string | null }[]>`
    select id, name, source_id, classification, classification_inherited, owner_user_id, parent_id
    from source_objects where id in ${tx(input.ids)} for update`;
  const inherit = input.classification === "inherit";
  // Nur Unterobjekte können erben; bei obersten Objekten ist „erben“ nicht möglich.
  const targets = before.filter((row) => (inherit ? row.parent_id !== null && !row.classification_inherited : row.classification_inherited || row.classification !== input.classification));
  if (targets.length === 0) return [];
  if (inherit) {
    await tx`
      update source_objects set classification_inherited = true, classified_at = now(), classified_by = ${input.userId}
      where id in ${tx(targets.map((row) => row.id))}`;
  } else {
    await tx`
      update source_objects set classification = ${input.classification as Classification}, classification_inherited = false,
        classified_at = now(), classified_by = ${input.userId}
      where id in ${tx(targets.map((row) => row.id))}`;
  }
  for (const sourceId of new Set(targets.map((row) => row.source_id))) await propagateClassification(tx, sourceId);
  const after = new Map(
    (await tx<{ id: string; classification: Classification }[]>`
      select id, classification from source_objects where id in ${tx(targets.map((row) => row.id))}`).map((row) => [row.id, row.classification]),
  );
  return targets.map((row) => ({
    id: row.id,
    name: row.name,
    sourceId: row.source_id,
    from: row.classification,
    to: after.get(row.id) ?? row.classification,
    ownerUserId: row.owner_user_id,
    inherited: inherit,
  }));
}

// ---- Connector-Zugang ----------------------------------------------------------------------------------------

export function connectorContext(deps: SourceDeps, source: SourceInfo): ConnectorContext {
  return {
    source,
    credentials: credentialAccess(deps.sql, deps.vault, source.id, sourceOAuth(deps, source)),
    accounts: accountAccess(deps.sql, deps.vault, source.id),
    fetch: deps.fetch ?? fetch,
    logger: deps.logger,
  };
}

/** OAuth der Quelle, wenn ihr Connector sich per OAuth anmeldet. */
export function sourceOAuth(deps: Pick<SourceDeps, "fetch">, source: Pick<SourceInfo, "kind" | "config">): SourceOAuth | undefined {
  const provider = connectorFor(source.kind).oauth;
  return provider ? { provider, config: source.config, fetch: deps.fetch ?? fetch } : undefined;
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
  /** Automatisch zugeordnete Konten (Kontozuordnung über die E-Mail-Adresse). */
  linked?: number;
  /** Neue Objekte, deren Name eine strengere Stufe nahelegt. */
  suggestions?: { name: string; suggestion: Classification }[];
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
    let ctx = connectorContext(deps, source);
    const runChecks = async (): Promise<HealthCheck[]> => {
      try {
        return await connector.healthCheck(ctx);
      } catch (error) {
        return [{ id: "check", label: "Prüfung", status: "red", message: errorMessage(error) }];
      }
    };

    let checks = await runChecks();
    let health = worstStatus(checks);
    const accessOk = !checks.some((check) => check.id === "access" && check.status === "red");

    let syncError: string | null = null;
    let added: string[] = [];
    let missing: string[] = [];
    let reappeared: string[] = [];
    let personal = { added: 0, missing: 0, reappeared: 0 };
    let suggestions: { name: string; suggestion: Classification }[] = [];
    let linked: { userId: string; login: string }[] = [];
    let total = 0;
    if (accessOk && connector.findAccounts) {
      // Kontozuordnung automatisch über die E-Mail-Adresse, nur für Personen ohne (auch ohne entfernte) Zuordnung.
      try {
        const candidates = await sql<{ userId: string; email: string }[]>`
          select u.id as "userId", u.email from users u
          where u.active and u.email is not null and u.email <> ''
            and not exists (select 1 from source_accounts a where a.source_id = ${sourceId} and a.user_id = u.id)
            and not exists (select 1 from source_accounts a where a.source_id = ${sourceId} and lower(a.login) = lower(u.email) and a.state = 'active')`;
        if (candidates.length) {
          linked = await connector.findAccounts(ctx, candidates);
          for (const link of linked) {
            await sql.begin(async (tx) => {
              await upsertUserAccount(tx, { sourceId, userId: link.userId, login: link.login, origin: "auto", createdBy: null });
              await appendAuditTx(tx, {
                category: "system",
                action: "account.linked",
                actorUserId: null,
                actorLabel: "System",
                targetType: "user",
                targetId: link.userId,
                details: { source: source.name, login: link.login, origin: "auto" },
              });
            });
          }
        }
      } catch (error) {
        deps.logger.warn({ err: error, sourceId }, "Kontozuordnung fehlgeschlagen");
      }
      if (linked.length) {
        // Neue Postfächer: Prüfung und Objekte mit frischem Kontext, damit sie mitzählen.
        ctx = connectorContext(deps, source);
        checks = await runChecks();
        health = worstStatus(checks);
      }
    }
    if (accessOk && connector.listObjects) {
      try {
        const listed = await connector.listObjects(ctx);
        const discovered = Array.isArray(listed) ? listed : listed.objects;
        const keepUnder = Array.isArray(listed) ? [] : listed.keepUnder;
        const kept = (externalId: string) => keepUnder.some((prefix) => externalId === prefix || externalId.startsWith(`${prefix}/`));
        total = discovered.length;
        ({ added, missing, reappeared, personal, suggestions } = await sql.begin(async (tx) => {
          const existing = await tx<{ id: string; external_id: string; missing_since: Date | null; name: string; owner_user_id: string | null }[]>`
            select id, external_id, missing_since, name, owner_user_id from source_objects where source_id = ${sourceId}`;
          const known = new Map(existing.map((row) => [row.external_id, row]));
          const seen = new Set<string>();
          const result = {
            added: [] as string[],
            missing: [] as string[],
            reappeared: [] as string[],
            personal: { added: 0, missing: 0, reappeared: 0 },
            suggestions: [] as { name: string; suggestion: Classification }[],
          };
          // Namen persönlicher Postfächer und Ordner kommen nicht ins Log, nur ihre Anzahl.
          const note = (list: "added" | "missing" | "reappeared", name: string, owned: boolean) => {
            if (owned) result.personal[list] += 1;
            else result[list].push(name);
          };
          const ids = new Map<string, string>();
          const fresh = new Set<string>();
          for (const object of discovered) {
            seen.add(object.externalId);
            const previous = known.get(object.externalId);
            const owner = object.ownerUserId ?? null;
            if (!previous) {
              fresh.add(object.externalId);
              note("added", object.name, owner !== null);
              const suggestion = suggestClassification(object.name);
              if (suggestion && owner === null) result.suggestions.push({ name: object.name, suggestion });
            } else if (previous.missing_since) note("reappeared", object.name, owner !== null);
            const isChild = Boolean(object.parentExternalId);
            const [row] = await tx<{ id: string }[]>`
              insert into source_objects (source_id, external_id, kind, name, metadata, owner_user_id, classification)
              values (${sourceId}, ${object.externalId}, ${object.kind}, ${object.name},
                ${tx.json(object.metadata as postgres.JSONValue)}, ${owner},
                ${isChild ? "unclassified" : (object.initialClassification ?? "unclassified")})
              on conflict (source_id, external_id) do update set
                kind = excluded.kind, name = excluded.name, metadata = excluded.metadata, owner_user_id = excluded.owner_user_id,
                last_seen_at = now(), missing_since = null
              returning id`;
            ids.set(object.externalId, row!.id);
          }
          // Elternobjekte setzen. Neue Unterobjekte erben (KONZEPT.md, Abschnitt 7). Ein Objekt, das kein
          // Elternobjekt mehr hat, behält seine Stufe als eigene.
          for (const object of discovered) {
            const id = ids.get(object.externalId)!;
            const parentId = object.parentExternalId ? (ids.get(object.parentExternalId) ?? null) : null;
            const adopt = parentId !== null && object.inheritIfUnclassified === true;
            const inherit = parentId !== null && fresh.has(object.externalId);
            await tx`
              update source_objects set parent_id = ${parentId},
                classification_inherited = ${inherit} or (${adopt} and classification = 'unclassified') or (classification_inherited and ${parentId !== null})
              where id = ${id} and (parent_id is distinct from ${parentId} or ${inherit} or (${adopt} and classification = 'unclassified' and not classification_inherited))`;
          }
          const gone: string[] = [];
          for (const row of existing) {
            if (seen.has(row.external_id) || kept(row.external_id)) continue;
            if (!row.missing_since) {
              note("missing", row.name, row.owner_user_id !== null);
              gone.push(row.id);
            }
          }
          if (gone.length) await tx`update source_objects set missing_since = now() where id in ${tx(gone)}`;
          await propagateClassification(tx, sourceId);
          // Grundregel Postfächer: Rechte auf ein persönliches Postfach hat nur die Person, der es gehört.
          await tx`
            delete from user_object_grants g using source_objects o
            where o.id = g.object_id and o.source_id = ${sourceId} and o.owner_user_id is not null
              and g.user_id <> o.owner_user_id`;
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
    const personalChanged = personal.added + personal.missing + personal.reappeared > 0;
    if (added.length || missing.length || reappeared.length || personalChanged || healthChanged || (syncError && actor.userId)) {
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
          ...(personalChanged ? { personal } : {}),
          ...(suggestions.length ? { suggestions } : {}),
          ...(healthChanged ? { health: { from: before?.health_status ?? "unknown", to: health } } : {}),
          ...(syncError ? { error: syncError } : {}),
        },
      });
    }
    if (added.length) deps.logger.info({ source: source.name, added: added.length }, "Neue Objekte, bitte einstufen");
    return { status: "done", health, total, added, missing, reappeared, linked: linked.length, suggestions, error: syncError };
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
