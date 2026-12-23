import type { Connector, SourceObject } from "../connectors/types.js";

/**
 * Hinweis „öffentlich in der Quelle“ pro Objekt (KONZEPT.md, Abschnitt 7). Ist ein Ordner öffentlich, gilt das auch für
 * alles darunter. Nur eine Anzeige: Einstufung und Rechte ändern sich dadurch nicht.
 */
export function publicNotes(
  connector: Pick<Connector, "publicNote">,
  objects: Pick<SourceObject, "id" | "name" | "kind" | "metadata" | "parentId">[],
): Map<string, string> {
  const notes = new Map<string, string>();
  if (!connector.publicNote) return notes;
  const byId = new Map(objects.map((object) => [object.id, object]));
  for (const object of objects) {
    let current: (typeof objects)[number] | undefined = object;
    for (let depth = 0; current && depth < 20; depth++) {
      const note = connector.publicNote(current);
      if (note) {
        notes.set(object.id, current === object ? note : `${note} (über ${current.name})`);
        break;
      }
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
  }
  return notes;
}
