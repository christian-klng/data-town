import { IconCalendar } from "@tabler/icons-react";
import type { CityObject } from "../api";

/** Symbol für Objekte, die keine Ordner sind: Kalender stehen in der Nextcloud neben den Ordnern. */
export function KindIcon({ object }: { object: CityObject }) {
  if (object.kind !== "calendar") return null;
  return <IconCalendar size={14} stroke={1.8} role="img" aria-label="Kalender" style={{ flexShrink: 0 }} />;
}
