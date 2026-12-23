import type { CityObject } from "../api";

/** Objekte als Baum (Postfach → Ordner, Nextcloud-Ordner → Unterordner). */

export interface TreeRow {
  object: CityObject;
  depth: number;
  /** Name ohne den Pfad des Elternobjekts. */
  label: string;
}

/** Tiefensuche in Namensreihenfolge; Objekte ohne sichtbares Elternobjekt stehen oben. */
export function treeRows(objects: CityObject[], compare: (a: CityObject, b: CityObject) => number): TreeRow[] {
  const ids = new Set(objects.map((object) => object.id));
  const children = new Map<string | null, CityObject[]>();
  for (const object of objects) {
    const parent = object.parentId && ids.has(object.parentId) ? object.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), object]);
  }
  const byId = new Map(objects.map((object) => [object.id, object]));
  const rows: TreeRow[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const object of [...(children.get(parent) ?? [])].sort(compare)) {
      const parentName = parent ? byId.get(parent)?.name : null;
      const label = parentName && object.name.startsWith(`${parentName}/`) ? object.name.slice(parentName.length + 1) : object.name;
      rows.push({ object, depth, label });
      if (depth < 20) visit(object.id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/** Nach Namen, Miro-Bereiche nach den Boards ohne Bereich, Kalender nach den Ordnern. */
const last = (object: CityObject) => Number(object.kind === "space" || object.kind === "calendar");
export const byName = (a: CityObject, b: CityObject) => last(a) - last(b) || a.name.localeCompare(b.name, "de");

export const isTree = (objects: CityObject[]) => objects.some((object) => object.parentId);
