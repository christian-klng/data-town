/**
 * Sammelaktion „ganze Quelle einstufen“ (KONZEPT.md, Abschnitt 7). Eine Quelle hat keine eigene Stufe: Der Klick setzt
 * einmalig die Stufe ihrer Objekte, neue Objekte kommen weiter als ⬜.
 */

type Classification = "unclassified" | "public" | "internal" | "personal" | "blocked";

/** Was die Sammelaktion von einem Objekt der Stadt braucht (ohne ../api, damit die Tests ohne Browser-Typen laufen). */
export interface Classifiable {
  id: string;
  parentId: string | null;
  inherited: boolean;
  classification: Classification;
  suggestion: Classification | null;
}

const STRICTNESS: Record<Classification, number> = { unclassified: 0, public: 1, internal: 2, personal: 3, blocked: 4 };

export type ClassifyValue = Classification | "inherit";

export interface BulkPlan<T> {
  /** Objekte, die eine eigene Stufe bekommen. Unterobjekte, die erben, stehen nicht darin. */
  targets: T[];
  /** Offene Objekte, die offen bleiben, weil ihr Vorschlag strenger ist als die gewählte Stufe. */
  skipped: T[];
  /** So viele Objekte ändern sich, mit den erbenden. */
  affected: number;
  /** Nichts Offenes mehr: Die Aktion ändert vorhandene Stufen und braucht eine Rückfrage. */
  overwrites: boolean;
}

export function planBulk<T extends Classifiable>(objects: T[], value: Classification): BulkPlan<T> {
  const open = objects.filter((object) => object.classification === "unclassified");
  const openIds = new Set(open.map((object) => object.id));
  const roots = open.filter((object) => !(object.inherited && object.parentId && openIds.has(object.parentId)));
  const skipped = roots.filter((object) => object.suggestion && STRICTNESS[object.suggestion] > STRICTNESS[value]);
  const targets = roots.filter((object) => !skipped.includes(object));
  if (targets.length > 0) return { targets, skipped, affected: withHeirs(objects, targets), overwrites: false };

  // Eigene Stufen von Unterobjekten bleiben, auch wenn sich das Objekt darüber ändert.
  const ids = new Set(objects.map((object) => object.id));
  const changes = objects.filter((object) => !(object.parentId && ids.has(object.parentId)) && object.classification !== value);
  return { targets: changes, skipped: [], affected: withHeirs(objects, changes), overwrites: true };
}

function withHeirs(objects: Classifiable[], targets: Classifiable[]): number {
  const byId = new Map(objects.map((object) => [object.id, object]));
  const targetIds = new Set(targets.map((object) => object.id));
  return objects.filter((object) => {
    let current: Classifiable | undefined = object;
    for (let depth = 0; current && depth < 20; depth++) {
      if (targetIds.has(current.id)) return true;
      current = current.inherited && current.parentId ? byId.get(current.parentId) : undefined;
    }
    return false;
  }).length;
}

/** Was nötig ist, um die Objekte auf ihren jetzigen Stand zurückzusetzen, gruppiert nach Stufe. */
export function undoSteps(objects: Classifiable[]): { ids: string[]; classification: ClassifyValue }[] {
  const groups = new Map<ClassifyValue, string[]>();
  for (const object of objects) {
    const value = object.inherited ? "inherit" : object.classification;
    groups.set(value, [...(groups.get(value) ?? []), object.id]);
  }
  return [...groups].map(([classification, ids]) => ({ ids, classification }));
}
