/** Zugriff pro Person und Quelle (KONZEPT.md, Abschnitt 8). Von Server und Oberfläche genutzt. */
export const ACCESS_MODES = ["global", "custom", "none"] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

export const ACCESS_MODE_LABELS: Record<AccessMode, string> = {
  global: "Wie global",
  custom: "Angepasst",
  none: "Kein Zugriff",
};

/**
 * Stufe einer Person mit „Wie global“ in einem Bereich: die der Quelle. Ausnahme: Ein Postfach, das einer Person
 * zugeordnet ist, gilt nur für sie. Für andere gibt es ein Admin über „Angepasst“ frei.
 */
export function globalLevelFor<L>(object: { ownerUserId?: string | null }, level: L | null, userId: string): L | null {
  return object.ownerUserId && object.ownerUserId !== userId ? null : level;
}
