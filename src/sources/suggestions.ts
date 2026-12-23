import type { Classification } from "../connectors/types.js";

/**
 * Vorschläge für die Einstufung anhand des Namens (KONZEPT.md, Abschnitt 7). Entscheiden muss ein Admin:
 * Ein Vorschlag ändert nichts, neue Unterordner erben trotzdem die Stufe ihres Elternordners.
 */

/** Heikle Begriffe: Vorschlag 🔴 (Art. 9 DSGVO, Personalsachen, Vertrauliches). */
const BLOCKED_TERMS = [
  "gehalt",
  "gehälter",
  "gehaelter",
  "lohn",
  "löhne",
  "bewerbung",
  "kranken",
  "krankmeldung",
  "arzt",
  "ärzt",
  "gesundheit",
  "personal",
  "privat",
  "vertraulich",
  "betriebsrat",
  "kündigung",
  "kuendigung",
  "abmahnung",
];

/** Personenbezogene Daten: Vorschlag 🟡. */
const PERSONAL_TERMS = ["kunden", "kunde", "kontakte", "kontakt", "bewerber", "adressen", "mitglieder"];

/** Das letzte Stück eines Pfads, z.B. "Bewerbungen" aus "anna@firma.de/INBOX/Bewerbungen". */
function leaf(name: string): string {
  const parts = name.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? name).toLowerCase();
}

/**
 * Vorschlag für den Namen oder null. Geprüft wird nur das letzte Stück des Pfads. Kalender sind immer mindestens 🟡,
 * weil Termine Namen und Teilnehmer enthalten.
 */
export function suggestClassification(name: string, kind?: string): Classification | null {
  const value = leaf(name);
  if (BLOCKED_TERMS.some((term) => value.includes(term))) return "blocked";
  if (kind === "calendar") return "personal";
  if (PERSONAL_TERMS.some((term) => value.includes(term))) return "personal";
  return null;
}
