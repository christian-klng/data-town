import type { AnySql } from "../auth/users.js";
import { CONNECTORS, connectorFor } from "../connectors/registry.js";
import {
  actionFits,
  ACTION_LEVELS,
  levelAllows,
  LEVEL_RANK,
  RELEASABLE,
  unavailableActions,
  type ActionDefinition,
  type ActionLevel,
  type Classification,
  type Connector,
  type HealthCheck,
  type SourceKind,
  type SourceObject,
  type ToolDefinition,
} from "../connectors/types.js";
import { activeStops, stopForUser, stoppedSourceIds, type EmergencyStop } from "../safety/emergency.js";
import { globalLevelFor } from "../shared/access.js";
import { loadAreaLimits, mcpAreaLevel, parentMap, type AreaLevel, type AreaLimit } from "./limits.js";
import type { McpScope } from "./mcps.js";

/**
 * Effektive Rechte eines MCP (KONZEPT.md, Abschnitt 8): Eine Aktion ist nur erlaubt, wenn sie auf allen drei Ebenen
 * erlaubt ist (Quelle → Person → MCP), das Objekt freigegeben ist und kein Not-Aus greift.
 *
 * Diese eine Funktion rechnet für den MCP-Endpunkt (welche Werkzeuge, welche Objekte) und für die Ansicht
 * „effektive Rechte“. So laufen Anzeige und Wirklichkeit nie auseinander. Sie wird bei jeder Anfrage frisch
 * berechnet; jede Änderung wirkt deshalb sofort.
 */

// ---- Vorlagen (MCP-Ebene, „wie“) ---------------------------------------------------------------------------

/** Quelle, wie die Vorlage sie braucht. */
export interface ScopeSource {
  id: string;
  kind: SourceKind;
}

/** Kontext, um zwei Einstellungen eines MCP zu vergleichen: alle Quellen und Objekte der Instanz. */
export interface ScopeContext {
  sources: ScopeSource[];
  objects: { id: string; parentId: string | null; sourceId: string }[];
}

export async function loadScopeContext(sql: AnySql): Promise<ScopeContext> {
  const [sources, objects] = await Promise.all([
    sql<ScopeSource[]>`select id, kind from sources`,
    sql<{ id: string; parentId: string | null; sourceId: string }[]>`
      select id, parent_id as "parentId", source_id as "sourceId" from source_objects`,
  ]);
  return { sources: [...sources], objects: [...objects] };
}

/** Häkchen bei „Benutzerdefiniert“: Aktion pro Quelle. */
export function actionKey(sourceId: string, actionId: string): string {
  return `${sourceId}:${actionId}`;
}

/** Erlaubt die Vorlage diese Aktion in dieser Quelle? */
export function templateAllows(scope: Pick<McpScope, "template" | "customActions">, source: ScopeSource, action: ActionDefinition): boolean {
  switch (scope.template) {
    case "read_only":
      return action.level === "read" && !action.excludedFromReadOnly;
    case "read_draft":
      return action.level !== "execute";
    case "read_draft_execute":
      return true;
    case "custom":
      return scope.customActions.includes(actionKey(source.id, action.id));
  }
}

/** Alle Aktionen, die eine Vorlage erlaubt, als "<sourceId>:<action>". */
export function templateActionSet(scope: Pick<McpScope, "template" | "customActions">, sources: ScopeSource[]): Set<string> {
  const result = new Set<string>();
  for (const source of sources) {
    for (const action of connectorFor(source.kind).actions) if (templateAllows(scope, source, action)) result.add(actionKey(source.id, action.id));
  }
  return result;
}

export function templateHasExecute(scope: Pick<McpScope, "template" | "customActions">, sources: ScopeSource[]): boolean {
  return sources.some((source) => connectorFor(source.kind).actions.some((action) => action.level === "execute" && templateAllows(scope, source, action)));
}

/** Stufe des MCP pro Objekt als Rang (0 = nichts, 4 = keine Grenze). */
function mcpRank(objectId: string, parents: Map<string, string | null>, objectLevels: Record<string, AreaLevel>): number {
  const level = mcpAreaLevel(objectId, parents, objectLevels);
  return level === "all" ? 4 : level ? LEVEL_RANK[level] : 0;
}

/** Alle ⚡-Aktionen, die Vorlage und Quellen-Auswahl zusammen erlauben. */
function executeActions(scope: McpScope, sources: ScopeSource[]): string[] {
  return sources
    .filter((source) => scope.sourceIds === null || scope.sourceIds.includes(source.id))
    .flatMap((source) =>
      connectorFor(source.kind)
        .actions.filter((action) => action.level === "execute" && templateAllows(scope, source, action))
        .map((action) => actionKey(source.id, action.id)),
    );
}

/** Gibt `next` mehr her als `previous`? Mehr Aktionen, mehr Quellen oder mehr in einem Bereich. */
export function scopeExpands(previous: McpScope, next: McpScope, context: ScopeContext): { expands: boolean; addsExecute: boolean } {
  const before = templateActionSet(previous, context.sources);
  const after = templateActionSet(next, context.sources);
  const added = [...after].filter((key) => !before.has(key));
  const moreSources =
    previous.sourceIds !== null && (next.sourceIds === null || next.sourceIds.some((id) => !previous.sourceIds!.includes(id)));
  const kindOf = new Map(context.sources.map((source) => [source.id, source.kind]));
  const levelOfKey = (key: string) => {
    const [sourceId, actionId] = key.split(":") as [string, string];
    const kind = kindOf.get(sourceId);
    return kind ? connectorFor(kind).actions.find((action) => action.id === actionId)?.level : undefined;
  };
  let addsExecute = added.some((key) => levelOfKey(key) === "execute");
  // Auch ohne neue Aktion in der Vorlage: Eine Quelle, die dazukommt, bringt ihre ⚡-Aktionen mit.
  const executeBefore = new Set(executeActions(previous, context.sources));
  if (executeActions(next, context.sources).some((key) => !executeBefore.has(key))) addsExecute = true;
  const parents = parentMap(context.objects);
  let moreAreas = false;
  for (const object of context.objects) {
    const was = mcpRank(object.id, parents, previous.objectLevels);
    const will = mcpRank(object.id, parents, next.objectLevels);
    if (will > was) {
      moreAreas = true;
      if (was < LEVEL_RANK.execute && will >= LEVEL_RANK.execute && templateHasExecute(next, context.sources)) addsExecute = true;
    }
  }
  return { expands: added.length > 0 || moreSources || moreAreas, addsExecute };
}

// ---- Effektive Rechte ----------------------------------------------------------------------------------------

/** Die Ebene, die sperrt, in der Reihenfolge, in der geprüft wird. */
export type Blocker = "not_aus" | "einstufung" | "quelle" | "bereich" | "person" | "vorlage" | "mcp_quellen" | "mcp_bereiche";

export const BLOCKER_LABELS: Record<Blocker, string> = {
  not_aus: "Not-Aus",
  einstufung: "Einstufung",
  quelle: "Quelle",
  bereich: "Bereich",
  person: "Person",
  vorlage: "Vorlage",
  mcp_quellen: "MCP-Quellen",
  mcp_bereiche: "MCP-Bereiche",
};

export interface Cell {
  allowed: boolean;
  blockedBy: Blocker | null;
  reason: string | null;
}

export interface EffectiveObject {
  object: SourceObject;
  sourceName: string;
  sourceKind: SourceKind;
  /** Das Recht der Person kommt von einem Elternobjekt. */
  inherited: boolean;
  read: Cell;
  draft: Cell;
  execute: Cell;
  /** Im Bereich einzeln abgeschaltete Aktionen (Admin-Ebene). */
  disabledActions: string[];
  /** In der ganzen Quelle nicht mögliche Aktionen (laut Gesundheitsprüfung, z.B. Versionen aus), mit Grund. */
  unavailableActions: Record<string, string>;
  /** Für das Angebot der Werkzeuge: dieselben Stufen ohne den Not-Aus der Person. */
  offerable: Record<ActionLevel, boolean>;
}

export interface AllowedTool {
  connector: Connector;
  action: ActionDefinition;
  tool: ToolDefinition;
}

export interface EffectiveRights {
  /** Not-Aus für die ganze Person (global oder persönlich). Werkzeuge bleiben sichtbar, jeder Aufruf wird abgelehnt. */
  stop: EmergencyStop | null;
  /** Objekte, auf die die Person ein Recht hat, mit dem Ergebnis pro Stufe. */
  objects: EffectiveObject[];
  /** Werkzeuge, die der KI angeboten werden. */
  tools: AllowedTool[];
  /** Die Einstellung des MCP, für die Prüfung einzelner Aktionen. */
  scope: McpScope;
}

const CLASSIFICATION_REASON: Partial<Record<Classification, string>> = {
  unclassified: "nicht eingestuft",
  blocked: "🔴 gesperrt, für die KI unsichtbar",
};

interface SourceRow {
  id: string;
  kind: SourceKind;
  name: string;
  access_level: ActionLevel;
  health_checks: HealthCheck[] | null;
}

interface ObjectGrantRow {
  id: string;
  source_id: string;
  external_id: string;
  kind: string;
  name: string;
  metadata: Record<string, unknown>;
  classification: Classification;
  missing_since: Date | null;
  parent_id: string | null;
  owner_user_id: string | null;
  can_read: boolean;
  can_write: boolean;
  can_execute: boolean;
  /** Das Recht kommt von einem Elternobjekt. */
  inherited: boolean;
  /** Zugriff „Wie global“: Es gilt die Grenze des Bereichs, die can_*-Felder zählen nicht. */
  from_global: boolean;
}

/**
 * Objekte, auf die eine Person Zugriff haben kann: alle Objekte der Quellen mit „Wie global“ und die einzeln
 * vergebenen der Quellen mit „Angepasst“. Quellen mit „Kein Zugriff“ fehlen. Einzelne Rechte mit Vererbung (KONZEPT.md, Abschnitt 8, „Verschachtelt“): Ein Recht auf einen
 * Ordner gilt für alles darunter, bis ein Unterobjekt eine eigene Zeile hat (auch „kein Recht“).
 */
export async function grantedObjects(sql: AnySql, userId: string): Promise<ObjectGrantRow[]> {
  return sql<ObjectGrantRow[]>`
    with recursive granted as (
      select o.id, g.can_read, g.can_write, g.can_execute, false as inherited, 0 as depth
      from user_object_grants g join source_objects o on o.id = g.object_id
        join user_source_access a on a.user_id = g.user_id and a.source_id = o.source_id and a.mode = 'custom'
      where g.user_id = ${userId}
      union all
      select c.id, p.can_read, p.can_write, p.can_execute, true, p.depth + 1
      from granted p join source_objects c on c.parent_id = p.id
      where p.depth < 50
        and not exists (select 1 from user_object_grants x where x.user_id = ${userId} and x.object_id = c.id)
    ), rights as (
      select id, can_read, can_write, can_execute, inherited, false as from_global from granted
      union all
      select o.id, true, false, false, false, true from source_objects o
      where not exists (
        select 1 from user_source_access a
        where a.user_id = ${userId} and a.source_id = o.source_id and a.mode <> 'global'
      )
    )
    select o.id, o.source_id, o.external_id, o.kind, o.name, o.metadata, o.classification, o.missing_since,
      o.parent_id, o.owner_user_id, g.can_read, g.can_write, g.can_execute, g.inherited, g.from_global
    from rights g join source_objects o on o.id = g.id
    where g.can_read
    order by lower(o.name)`;
}

function grantLevel(row: Pick<ObjectGrantRow, "can_read" | "can_write" | "can_execute">): ActionLevel | null {
  if (row.can_execute) return "execute";
  if (row.can_write) return "draft";
  if (row.can_read) return "read";
  return null;
}

const SOURCE_LEVEL_REASON: Record<ActionLevel, string> = {
  read: "Quelle nur lesend",
  draft: "Quelle erlaubt kein ⚡ Ausführen",
  execute: "",
};

/** Warum der Bereich eine Stufe nicht hergibt. */
function areaReason(limit: ActionLevel | null): string {
  return !limit ? "im Bereich nicht erlaubt" : limit === "read" ? "Bereich nur lesend" : "Bereich erlaubt kein ⚡ Ausführen";
}

function mcpAreaReason(limit: ActionLevel | null): string {
  return !limit ? "Bereich nicht für diesen MCP" : limit === "read" ? "MCP in diesem Bereich nur lesend" : "MCP in diesem Bereich ohne ⚡";
}

export async function effectiveRights(
  sql: AnySql,
  input: { userId: string; scope: McpScope; stops?: EmergencyStop[] },
): Promise<EffectiveRights> {
  const stops = input.stops ?? (await activeStops(sql));
  const personStop = stopForUser(stops, input.userId);
  const stoppedSources = stoppedSourceIds(stops);
  const sources = await sql<SourceRow[]>`select id, kind, name, access_level, health_checks from sources`;
  const unavailable = new Map(sources.map((source) => [source.id, unavailableActions(source.health_checks)]));
  const byId = new Map(sources.map((source) => [source.id, source]));
  const rows = await grantedObjects(sql, input.userId);
  const sourceIds = [...new Set(rows.map((row) => row.source_id))];
  const limits = sourceIds.length ? await loadAreaLimits(sql, sourceIds) : new Map<string, AreaLimit>();
  const hasMcpAreas = Object.keys(input.scope.objectLevels ?? {}).length > 0;
  const parents = hasMcpAreas
    ? parentMap(await sql<{ id: string; parentId: string | null }[]>`select id, parent_id as "parentId" from source_objects`)
    : new Map<string, string | null>();

  const objects: EffectiveObject[] = [];
  for (const row of rows) {
    const source = byId.get(row.source_id);
    if (!source) continue;
    const connector = connectorFor(source.kind);
    const object: SourceObject = {
      id: row.id,
      sourceId: row.source_id,
      externalId: row.external_id,
      kind: row.kind,
      name: row.name,
      metadata: row.metadata,
      classification: row.classification,
      missingSince: row.missing_since?.toISOString() ?? null,
      parentId: row.parent_id,
      ownerUserId: row.owner_user_id,
    };
    const area = limits.get(row.id) ?? { level: source.access_level, disabledActions: [] as string[] };
    const granted = row.from_global ? globalLevelFor(object, area.level, input.userId) : grantLevel(row);
    if (row.from_global && !granted) continue;
    const mcpArea = hasMcpAreas ? mcpAreaLevel(row.id, parents, input.scope.objectLevels) : "all";
    const cell = (level: ActionLevel, honorPersonStop = true): Cell => {
      const block = (blockedBy: Blocker, reason: string): Cell => ({ allowed: false, blockedBy, reason });
      if (personStop && honorPersonStop) {
        return block("not_aus", personStop.scope === "global" ? "Not-Aus global" : "Not-Aus für die Person");
      }
      if (stoppedSources.has(source.id)) return block("not_aus", "Not-Aus für die Quelle");
      if (object.missingSince) return block("einstufung", "in der Quelle verschwunden");
      if (!RELEASABLE.includes(object.classification)) return block("einstufung", CLASSIFICATION_REASON[object.classification] ?? "nicht freigegeben");
      if (level !== "read") {
        const problem = connector.writeTargetProblem?.(object);
        if (problem) return block("einstufung", `kein Schreibziel: ${problem}`);
      }
      if (!levelAllows(source.access_level, level)) return block("quelle", SOURCE_LEVEL_REASON[source.access_level]);
      if (!area.level || !levelAllows(area.level, level)) return block("bereich", areaReason(area.level));
      if (!connector.actions.some((action) => action.level === level)) return block("quelle", "Quelle hat keine Aktion dieser Stufe");
      const usable = connector.actions.filter((action) => action.level === level && actionFits(action, object.kind) && !area.disabledActions.includes(action.id));
      if (usable.length === 0) return block("bereich", "alle Aktionen dieser Stufe im Bereich abgeschaltet");
      if (!granted || !levelAllows(granted, level)) return block("person", "nicht vergeben");
      if (!usable.some((action) => templateAllows(input.scope, source, action))) return block("vorlage", "Vorlage erlaubt es nicht");
      if (input.scope.sourceIds && !input.scope.sourceIds.includes(source.id)) return block("mcp_quellen", "Quelle nicht für diesen MCP");
      if (mcpArea !== "all" && (!mcpArea || !levelAllows(mcpArea, level))) return block("mcp_bereiche", mcpAreaReason(mcpArea));
      return { allowed: true, blockedBy: null, reason: null };
    };
    objects.push({
      object,
      sourceName: source.name,
      sourceKind: source.kind,
      inherited: row.inherited,
      read: cell("read"),
      draft: cell("draft"),
      execute: cell("execute"),
      disabledActions: area.disabledActions,
      unavailableActions: unavailable.get(source.id) ?? {},
      offerable: { read: cell("read", false).allowed, draft: cell("draft", false).allowed, execute: cell("execute", false).allowed },
    });
  }

  // Werkzeuge: nur für Quellen, die weder gestoppt noch für diesen MCP abgewählt sind, und nur Aktionen, die die
  // Vorlage dort erlaubt. Lesen wie bisher schon, wenn es noch kein lesbares Objekt gibt; sonst nur, wenn die Aktion
  // auf mindestens einem lesbaren Objekt geht. ✏️ und ⚡ nur, wenn es ein Objekt gibt, auf dem die Aktion geht.
  // Ein Not-Aus für die ganze Person blendet nichts aus: Jeder Aufruf wird mit einer Meldung abgelehnt.
  const usableSources = sources.filter(
    (source) => !stoppedSources.has(source.id) && (!input.scope.sourceIds || input.scope.sourceIds.includes(source.id)),
  );
  const tools: AllowedTool[] = [];
  for (const kind of new Set(usableSources.map((source) => source.kind))) {
    const connector = CONNECTORS[kind];
    const ofKind = usableSources.filter((source) => source.kind === kind);
    const entries = objects.filter((entry) => entry.sourceKind === kind && ofKind.some((source) => source.id === entry.object.sourceId));
    for (const tool of connector.tools) {
      const action = connector.actions.find((candidate) => candidate.id === tool.actionId);
      if (!action) continue;
      const allowedIn = ofKind.filter((source) => templateAllows(input.scope, source, action));
      if (allowedIn.length === 0) continue;
      const works = (entry: EffectiveObject) =>
        actionFits(action, entry.object.kind) &&
        entry.offerable[action.level] &&
        !entry.disabledActions.includes(action.id) &&
        !(action.id in entry.unavailableActions) &&
        allowedIn.some((source) => source.id === entry.object.sourceId);
      const readable = entries.filter((entry) => entry.offerable.read && allowedIn.some((source) => source.id === entry.object.sourceId));
      const offered = action.level === "read" ? readable.length === 0 || readable.some(works) : entries.some(works);
      if (offered) tools.push({ connector, action, tool });
    }
  }
  return { stop: personStop, objects, tools, scope: input.scope };
}

/** Für die Pipeline: Darf auf diesem Objekt eine Aktion der Stufe laufen? */
export function cellFor(rights: EffectiveRights, objectId: string, level: ActionLevel): Cell | null {
  const entry = rights.objects.find((candidate) => candidate.object.id === objectId);
  return entry ? entry[level] : null;
}

/** Für die Pipeline: Darf genau diese Aktion auf dem Objekt laufen? Stufe, einzeln abgeschaltete Aktion, Vorlage. */
export function actionCellFor(rights: EffectiveRights, objectId: string, action: ActionDefinition): Cell | null {
  const entry = rights.objects.find((candidate) => candidate.object.id === objectId);
  if (!entry) return null;
  if (!actionFits(action, entry.object.kind)) return { allowed: false, blockedBy: "quelle", reason: `„${action.label}“ gibt es hier nicht` };
  const cell = entry[action.level];
  if (!cell.allowed) return cell;
  const unavailable = entry.unavailableActions[action.id];
  if (unavailable) return { allowed: false, blockedBy: "quelle", reason: `„${action.label}“ nicht möglich: ${unavailable}` };
  if (entry.disabledActions.includes(action.id)) {
    return { allowed: false, blockedBy: "bereich", reason: `„${action.label}“ ist im Bereich abgeschaltet` };
  }
  if (!templateAllows(rights.scope, { id: entry.object.sourceId, kind: entry.sourceKind }, action)) {
    return { allowed: false, blockedBy: "vorlage", reason: "Vorlage erlaubt es nicht" };
  }
  return cell;
}

/** Objekte einer Art, die ein Werkzeug ohne Objekt-Parameter (z.B. „Repos auflisten“) sehen darf. */
export function readableObjects(rights: EffectiveRights, kind: SourceKind, action?: ActionDefinition): SourceObject[] {
  return rights.objects
    .filter((entry) => entry.sourceKind === kind && entry.read.allowed && (!action || actionCellFor(rights, entry.object.id, action)?.allowed))
    .map((entry) => entry.object);
}

export function maxLevel(levels: ActionLevel[]): ActionLevel | null {
  return levels.reduce<ActionLevel | null>((max, level) => (!max || LEVEL_RANK[level] > LEVEL_RANK[max] ? level : max), null);
}

export { ACTION_LEVELS };
