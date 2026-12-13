import { WEEKDAY_LABELS, type WorkingHours } from "../api";

/** „Mo–Fr 07:00–19:00 Uhr“, wie auf dem Server (src/safety/rules.ts). */
export function describeHours(hours: WorkingHours): string {
  const days = [...hours.days].sort((a, b) => a - b);
  const contiguous = days.length > 1 && days.every((day, i) => i === 0 || day === days[i - 1]! + 1);
  const dayText = contiguous
    ? `${WEEKDAY_LABELS[days[0]! - 1]}–${WEEKDAY_LABELS[days[days.length - 1]! - 1]}`
    : days.map((day) => WEEKDAY_LABELS[day - 1]).join(", ");
  return `${dayText || "keine Tage"} ${hours.start}–${hours.end} Uhr`;
}
