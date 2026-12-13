import type { AnySql } from "../auth/users.js";
import { CONNECTORS, connectorFor } from "../connectors/registry.js";
import {
  ACTION_LEVELS,
  levelAllows,
  LEVEL_RANK,
  RELEASABLE,
  type ActionDefinition,
  type ActionLevel,
  type Classification,
  type Connector,
  type SourceKind,
  type SourceObject,
  type ToolDefinition,
} from "../connectors/types.js";
import { activeStops, stopForUser, stoppedSourceIds, type EmergencyStop } from "../safety/emergency.js";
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

export function actionKey(kind: SourceKind, actionId: string): string {
  return `${kind}:${actionId}`;
}

/** Erlaubt die Vorlage diese Aktion? */
export function templateAllows(scope: Pick<McpScope, "template" | "customActions">, kind: SourceKind, action: ActionDefinition): boolean {
  switch (scope.template) {
    case "read_only":
      return action.level === "read" && !action.excludedFromReadOnly;
    case "read_draft":
      return action.level !== "execute";
    case "read_draft_execute":
      return true;
    case "custom":
      return scope.customActions.includes(actionKey(kind, action.id));
  }
}

/** Alle Aktionen, die eine Vorlage erlaubt, als "<kind>:<action>". */
export function templateActionSet(scope: Pick<McpScope, "template" | "customActions">): Set<string> {
  const result = new Set<string>();
  for (const connector of Object.values(CONNECTORS)) {
    for (const action of connector.actions) if (templateAllows(scope, connector.kind, action)) result.add(actionKey(connector.kind, action.id));
  }
  return result;
}

export function templateHasExecute(scope: Pick<McpScope, "template" | "customActions">): boolean {
  return Object.values(CONNECTORS).some((connector) =>
    connector.actions.some((action) => action.level === "execute" && templateAllows(scope, connector.kind, action)),
  );
}

/** Gibt `next` mehr her als `previous`? Mehr Aktionen oder mehr Quellen. */
export function scopeExpands(previous: McpScope, next: McpScope): { expands: boolean; addsExecute: boolean } {
  const before = templateActionSet(previous);
  const after = templateActionSet(next);
  const added = [...after].filter((key) => !before.has(key));
  const moreSources =
    previous.sourceIds !== null && (next.sourceIds === null || next.sourceIds.some((id) => !previous.sourceIds!.includes(id)));
  const addsExecute = added.some((key) => {
    const [kind, actionId] = key.split(":") as [SourceKind, string];
    return CONNECTORS[kind]?.actions.find((action) => action.id === actionId)?.level === "execute";
  });
  return { expands: added.length > 0 || moreSources, addsExecute };
}

// ---- Effektive Rechte ----------------------------------------------------------------------------------------

/** Die Ebene, die sperrt, in der Reihenfolge, in der geprüft wird. */
export type Blocker = "not_aus" | "einstufung" | "quelle" | "person" | "vorlage" | "mcp_quellen";

export const BLOCKER_LABELS: Record<Blocker, string> = {
  not_aus: "Not-Aus",
  einstufung: "Einstufung",
  quelle: "Quelle",
  person: "Person",
  vorlage: "Vorlage",
  mcp_quellen: "MCP-Quellen",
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
  read: Cell;
  draft: Cell;
  execute: Cell;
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
  can_read: boolean;
  can_write: boolean;
  can_execute: boolean;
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

export async function effectiveRights(
  sql: AnySql,
  input: { userId: string; scope: McpScope; stops?: EmergencyStop[] },
): Promise<EffectiveRights> {
  const stops = input.stops ?? (await activeStops(sql));
  const personStop = stopForUser(stops, input.userId);
  const stoppedSources = stoppedSourceIds(stops);
  const sources = await sql<SourceRow[]>`select id, kind, name, access_level from sources`;
  const byId = new Map(sources.map((source) => [source.id, source]));
  const rows = await sql<ObjectGrantRow[]>`
    select o.id, o.source_id, o.external_id, o.kind, o.name, o.metadata, o.classification, o.missing_since,
      g.can_read, g.can_write, g.can_execute
    from user_object_grants g join source_objects o on o.id = g.object_id
    where g.user_id = ${input.userId}
    order by lower(o.name)`;

  const objects: EffectiveObject[] = [];
  const usableLevels = new Set<string>();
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
    };
    const granted = grantLevel(row);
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
      if (!granted || !levelAllows(granted, level)) return block("person", "nicht vergeben");
      if (!connector.actions.some((action) => action.level === level && templateAllows(input.scope, source.kind, action))) {
        return block("vorlage", "Vorlage erlaubt es nicht");
      }
      if (input.scope.sourceIds && !input.scope.sourceIds.includes(source.id)) return block("mcp_quellen", "Quelle nicht für diesen MCP");
      return { allowed: true, blockedBy: null, reason: null };
    };
    objects.push({
      object,
      sourceName: source.name,
      sourceKind: source.kind,
      read: cell("read"),
      draft: cell("draft"),
      execute: cell("execute"),
    });
    // Für das Angebot der Werkzeuge zählt der Not-Aus der Person nicht (siehe unten).
    for (const level of ACTION_LEVELS) if (cell(level, false).allowed) usableLevels.add(`${source.kind}:${level}`);
  }

  // Werkzeuge: nur für Quellen, die weder gestoppt noch für diesen MCP abgewählt sind. Lesen wie bisher, sobald es
  // eine solche Quelle gibt. ✏️ und ⚡ nur, wenn es mindestens ein Objekt gibt, auf dem die Stufe tatsächlich geht.
  // Ein Not-Aus für die ganze Person blendet nichts aus: Jeder Aufruf wird mit einer Meldung abgelehnt.
  const usableKinds = new Set(
    sources
      .filter((source) => !stoppedSources.has(source.id) && (!input.scope.sourceIds || input.scope.sourceIds.includes(source.id)))
      .map((source) => source.kind),
  );
  const levelUsable = (kind: SourceKind, level: ActionLevel) => level === "read" || usableLevels.has(`${kind}:${level}`);

  const tools: AllowedTool[] = [];
  for (const kind of usableKinds) {
    const connector = CONNECTORS[kind];
    for (const tool of connector.tools) {
      const action = connector.actions.find((candidate) => candidate.id === tool.actionId);
      if (!action || !templateAllows(input.scope, kind, action)) continue;
      if (!levelUsable(kind, action.level)) continue;
      tools.push({ connector, action, tool });
    }
  }
  return { stop: personStop, objects, tools };
}

/** Für die Pipeline: Darf auf diesem Objekt eine Aktion der Stufe laufen? */
export function cellFor(rights: EffectiveRights, objectId: string, level: ActionLevel): Cell | null {
  const entry = rights.objects.find((candidate) => candidate.object.id === objectId);
  return entry ? entry[level] : null;
}

/** Objekte einer Art, die ein Werkzeug ohne Objekt-Parameter (z.B. „Repos auflisten“) sehen darf. */
export function readableObjects(rights: EffectiveRights, kind: SourceKind): SourceObject[] {
  return rights.objects.filter((entry) => entry.sourceKind === kind && entry.read.allowed).map((entry) => entry.object);
}

export function maxLevel(levels: ActionLevel[]): ActionLevel | null {
  return levels.reduce<ActionLevel | null>((max, level) => (!max || LEVEL_RANK[level] > LEVEL_RANK[max] ? level : max), null);
}

export { ACTION_LEVELS };
