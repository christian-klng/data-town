/**
 * Einstufung schlägt Rechte (KONZEPT.md, Abschnitt 8): Was nicht eingestuft oder gesperrt ist, lässt sich auf keiner
 * Ebene freigeben. Alle Schalter sind dann „nicht möglich“, auch wenn früher ein Recht vergeben wurde.
 */
type Classified = { classification: "unclassified" | "public" | "internal" | "personal" | "blocked" };

export function classificationLock(object: Classified): string | null {
  if (object.classification === "unclassified") return "erst einstufen";
  if (object.classification === "blocked") return "gesperrt, für die KI unsichtbar";
  return null;
}

/** Noch gar nichts eingestuft: Statt der Bereiche steht dann die Einstufung im Quellen-Popup. */
export function nothingClassified(objects: (Classified & { missing: boolean })[]): boolean {
  const present = objects.filter((object) => !object.missing);
  return present.length > 0 && present.every((object) => object.classification === "unclassified");
}

/** Ganze Quelle: gesperrt, wenn es Objekte gibt und keines davon freigegeben ist. */
export function sourceLock(objects: (Classified & { missing: boolean })[]): string | null {
  const present = objects.filter((object) => !object.missing);
  if (present.length === 0 || present.some((object) => classificationLock(object) === null)) return null;
  return present.every((object) => object.classification === "blocked") ? "Quelle gesperrt, für die KI unsichtbar" : "erst einstufen";
}

/** Grund am Schalter. Ein früher vergebenes Recht wirkt nicht, gilt aber nach dem Einstufen wieder. */
export function lockReason(object: Classified, hasRight: boolean): string | null {
  const lock = classificationLock(object);
  return lock && hasRight ? `${lock}. Das vergebene Recht ruht so lange` : lock;
}
