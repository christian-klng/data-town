import type { AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { LEVEL_RANK, type ActionLevel, type Classification, type SourceKind } from "../connectors/types.js";

/**
 * Rechte pro Bereich (KONZEPT.md, Abschnitt 8, „Überarbeitung“). Ein Bereich ist ein Objekt der Quelle: Ordner,
 * Repo, Postfach. Die Kette: Quelle → Bereich (Admin) → Person → MCP, dazu die Einstufung als Sperre.
 *
 * Admin-Ebene: Pro Bereich höchstens eine Stufe und einzeln abgeschaltete Aktionen. Ohne eigene Zeile erbt ein
 * Bereich vom nächsten Elternbereich mit Zeile, sonst gilt die Einstellung der Quelle. Die Quelle begrenzt immer.
 */

/** Stufe auf einer Ebene, die auch „nichts“ kennt. */
export type AreaLevel = ActionLevel | "none";
export const AREA_LEVELS: readonly AreaLevel[] = ["none", "read", "draft", "execute"];

export function areaRank(level: AreaLevel | null | undefined): number {
  return !level || level === "none" ? 0 : LEVEL_RANK[level];
}

/** Die niedrigere von zwei Stufen. null = nichts. */
export function minLevel(a: ActionLevel | null, b: ActionLevel | null): ActionLevel | null {
  if (!a || !b) return null;
  return LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b;
}

export function toActionLevel(level: AreaLevel | null | undefined): ActionLevel | null {
  return !level || level === "none" ? null : level;
}

export interface AreaLimit {
  /** Höchste Stufe im Bereich, schon begrenzt durch die Einstellung der Quelle. null = nichts. */
  level: ActionLevel | null;
  /** Einzeln abgeschaltete Aktionen (Kennung im Aktionskatalog des Connectors). */
  disabledActions: string[];
  /** Eigene Zeile. Sonst geerbt vom Elternbereich (inheritedFrom = "area") oder von der Quelle. */
  own: boolean;
  inheritedFrom: "area" | "source" | null;
  /** Eingestellte Stufe der eigenen oder geerbten Zeile, ohne Begrenzung durch die Quelle. null = Quelle. */
  configured: AreaLevel | null;
}

interface TreeObject {
  id: string;
  parentId: string | null;
}

/**
 * Nächster Wert im Baum: der eigene, sonst der des nächsten Elternobjekts mit Wert. Für die Admin-Ebene (Zeilen in
 * area_limits) und die MCP-Ebene (object_levels des MCP). null: bis ganz oben kein Wert. "unresolved": Der Baum hat
 * einen Kreis, ob oben eine Sperre steht, ist offen. Dann nichts erlauben.
 */
function nearest<T>(
  objectId: string,
  parents: Map<string, string | null>,
  values: Map<string, T> | Record<string, T>,
): { value: T; own: boolean } | "unresolved" | null {
  const get = (id: string): T | undefined => (values instanceof Map ? values.get(id) : values[id]);
  const seen = new Set<string>();
  let current: string | null | undefined = objectId;
  while (current) {
    if (seen.has(current)) return "unresolved";
    seen.add(current);
    const value = get(current);
    if (value !== undefined) return { value, own: current === objectId };
    current = parents.get(current);
  }
  return null;
}

export function parentMap(objects: TreeObject[]): Map<string, string | null> {
  return new Map(objects.map((object) => [object.id, object.parentId]));
}

/** Ergebnis für einen Bereich aus der Zeile (eigen oder geerbt) und der Einstellung der Quelle. */
export function resolveAreaLimit(
  objectId: string,
  parents: Map<string, string | null>,
  rows: Map<string, { maxLevel: AreaLevel; disabledActions: string[] }>,
  sourceLevel: ActionLevel,
): AreaLimit {
  const found = nearest(objectId, parents, rows);
  if (found === "unresolved") return { level: null, disabledActions: [], own: false, inheritedFrom: "area", configured: "none" };
  if (!found) return { level: sourceLevel, disabledActions: [], own: false, inheritedFrom: "source", configured: null };
  return {
    level: minLevel(sourceLevel, toActionLevel(found.value.maxLevel)),
    disabledActions: found.value.disabledActions,
    own: found.own,
    inheritedFrom: found.own ? null : "area",
    configured: found.value.maxLevel,
  };
}

/** Grenzen der Admin-Ebene für alle Objekte der genannten Quellen (oder aller Quellen). */
export async function loadAreaLimits(sql: AnySql, sourceIds?: string[]): Promise<Map<string, AreaLimit>> {
  const rows = await sql<
    { id: string; parent_id: string | null; access_level: ActionLevel; max_level: AreaLevel | null; disabled_actions: string[] | null }[]
  >`
    select o.id, o.parent_id, s.access_level, l.max_level, l.disabled_actions
    from source_objects o join sources s on s.id = o.source_id left join area_limits l on l.object_id = o.id
    where ${sourceIds ?? null}::uuid[] is null or o.source_id = any(${sourceIds ?? null}::uuid[])`;
  const parents = new Map(rows.map((row) => [row.id, row.parent_id]));
  const own = new Map(
    rows
      .filter((row) => row.max_level)
      .map((row) => [row.id, { maxLevel: row.max_level!, disabledActions: row.disabled_actions ?? [] }]),
  );
  return new Map(rows.map((row) => [row.id, resolveAreaLimit(row.id, parents, own, row.access_level)]));
}

export interface AreaCapabilities {
  /** Was der Admin für den Bereich einstellen kann: Lesen immer, Schreiben und Ausführen je nach Quelle. */
  canRead: boolean;
  canWrite: boolean;
  canExecute: boolean;
  readReason: string | null;
  writeReason: string | null;
  executeReason: string | null;
}

/** Einstufung schlägt Rechte: Grund, warum sich ein Objekt auf keiner Ebene freigeben lässt, oder null. */
export function classificationReason(classification: Classification): string | null {
  if (classification === "unclassified") return "erst einstufen";
  if (classification === "blocked") return "gesperrt, für die KI unsichtbar";
  return null;
}

/** Schalter der Admin-Ebene. Einschränken geht immer, erlauben nur, was eingestuft und nicht gesperrt ist. */
export function areaCapabilities(
  object: { classification: Classification; missingSince: string | null; metadata: Record<string, unknown>; kind: string },
  source: { kind: SourceKind; accessLevel: ActionLevel },
): AreaCapabilities {
  const readReason = object.missingSince ? "in der Quelle verschwunden" : classificationReason(object.classification);
  const targetProblem = connectorFor(source.kind).writeTargetProblem?.(object) ?? null;
  const writeReason = readReason ?? targetProblem ?? (LEVEL_RANK[source.accessLevel] < LEVEL_RANK.draft ? "Quelle nur lesend" : null);
  const executeReason = writeReason ?? (source.accessLevel !== "execute" ? "Quelle erlaubt kein Ausführen" : null);
  return {
    canRead: readReason === null,
    canWrite: writeReason === null,
    canExecute: executeReason === null,
    readReason,
    writeReason,
    executeReason,
  };
}

/**
 * MCP-Ebene pro Bereich: Stufe aus object_levels (eigener oder geerbter Eintrag). Ohne Eintrag: keine Grenze
 * („alles, was die Person darf“).
 */
export function mcpAreaLevel(objectId: string, parents: Map<string, string | null>, objectLevels: Record<string, AreaLevel>): ActionLevel | null | "all" {
  const found = nearest(objectId, parents, objectLevels);
  if (found === "unresolved") return null;
  if (!found) return "all";
  return toActionLevel(found.value);
}
