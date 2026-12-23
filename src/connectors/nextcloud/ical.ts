/**
 * Kleines iCalendar (RFC 5545), nur was die Kalender-Werkzeuge brauchen: Termine lesen, die die Nextcloud schon
 * aufgelöst hat (expand: Serien als einzelne Termine, Zeiten in UTC), und einen einzelnen Termin schreiben.
 */

/** Zeitpunkt oder Tag. Das Ende ganztägiger Termine ist der Tag danach. */
export type EventTime = { allDay: false; at: Date } | { allDay: true; date: string };

export interface CalendarEvent {
  title: string;
  start: EventTime;
  end: EventTime;
  location: string;
  description: string;
  organizer: string | null;
  attendees: { name: string; status: string | null }[];
  visibility: "public" | "confidential" | "private";
  cancelled: boolean;
  recurring: boolean;
}

// ---- Zeit -------------------------------------------------------------------------------------------------------

function wallClock(at: Date, timezone: string): { date: string; time: string; seconds: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}`, seconds: get("second") };
}

/** Kalendertag in der Zeitzone, z.B. "2027-01-12". */
export const localDate = (at: Date, timezone: string) => wallClock(at, timezone).date;

export function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** Ortszeit "2027-01-12T10:00:00" als Zeitpunkt. */
function fromLocal(local: string, timezone: string): Date {
  const target = Date.parse(`${local}Z`);
  let result = target;
  // Zweimal, damit die Abweichung auch rund um die Zeitumstellung stimmt.
  for (let round = 0; round < 2; round += 1) {
    const clock = wallClock(new Date(result), timezone);
    result += target - Date.parse(`${clock.date}T${clock.time}:${clock.seconds}Z`);
  }
  return new Date(result);
}

export const startOfDay = (date: string, timezone: string) => fromLocal(`${date}T00:00:00`, timezone);

/** Eingabe der KI: Datum, Ortszeit oder Zeit mit Abweichung. null, wenn ungültig (auch 31.02.). */
export function parseInput(value: string, timezone: string): EventTime | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return null;
  const date = match[1]!;
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return null;
  if (!match[2]) return { allDay: true, date };
  const local = `${date}T${match[2]}:${match[3]}:${match[4] ?? "00"}`;
  const at = match[5] ? new Date(`${local}${match[5]}`) : fromLocal(local, timezone);
  return Number.isNaN(at.getTime()) ? null : { allDay: false, at };
}

const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const withWeekday = (date: string) => `${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]} ${date}`;

export function formatWhen(event: { start: EventTime; end: EventTime }, timezone: string): string {
  if (event.start.allDay) {
    const last = event.end.allDay ? shiftDate(event.end.date, -1) : event.start.date;
    return `${withWeekday(event.start.date)}${last > event.start.date ? ` bis ${withWeekday(last)}` : ""}, ganztägig`;
  }
  const from = wallClock(event.start.at, timezone);
  const to = event.end.allDay ? from : wallClock(event.end.at, timezone);
  return `${withWeekday(from.date)} ${from.time} bis ${to.date === from.date ? "" : `${withWeekday(to.date)} `}${to.time} (${timezone})`;
}

// ---- Lesen ------------------------------------------------------------------------------------------------------

interface Property {
  name: string;
  params: Record<string, string>;
  value: string;
}

function parseLine(line: string): Property | null {
  // Doppelpunkt und Semikolon in Anführungszeichen gehören zum Parameter, z.B. CN="Meier; Max".
  const match = /^([A-Za-z0-9-]+)((?:;[A-Za-z0-9-]+=(?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)*):(.*)$/s.exec(line);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const param of match[2]!.matchAll(/;([A-Za-z0-9-]+)=((?:"[^"]*"|[^";:,]*)(?:,(?:"[^"]*"|[^";:,]*))*)/g)) params[param[1]!.toUpperCase()] = param[2]!.replace(/"/g, "");
  return { name: match[1]!.toUpperCase(), params, value: match[3]! };
}

const unescapeText = (value: string) => value.replace(/\\([\\;,nN])/g, (_, char: string) => (char === "n" || char === "N" ? "\n" : char));

function parseTime(property: Property | undefined, timezone: string): EventTime | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(property?.value.trim() ?? "");
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (!match[4]) return { allDay: true, date };
  const local = `${date}T${match[4]}:${match[5]}:${match[6]}`;
  if (match[7]) return { allDay: false, at: new Date(`${local}Z`) };
  // Aufgelöste Termine stehen in UTC. Nur zur Sicherheit: sonst die genannte Zeitzone, wenn bekannt.
  try {
    return { allDay: false, at: fromLocal(local, property!.params.TZID ?? timezone) };
  } catch {
    return { allDay: false, at: fromLocal(local, timezone) };
  }
}

function addDuration(start: EventTime, value: string | undefined): EventTime {
  const match = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value?.trim() ?? "");
  const [weeks, days, hours, minutes, seconds] = (match?.slice(1) ?? []).map((part) => Number(part ?? 0));
  const wholeDays = (weeks ?? 0) * 7 + (days ?? 0);
  // Ohne Ende und Dauer: ganztägig ein Tag, sonst ohne Länge (RFC 5545).
  if (start.allDay) return { allDay: true, date: shiftDate(start.date, wholeDays || 1) };
  return { allDay: false, at: new Date(start.at.getTime() + (wholeDays * 86_400 + (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0)) * 1000) };
}

const STATUS: Record<string, string> = { ACCEPTED: "zugesagt", DECLINED: "abgesagt", TENTATIVE: "vorläufig", "NEEDS-ACTION": "offen", DELEGATED: "delegiert" };

function personName(property: Property): string {
  const address = property.value.replace(/^mailto:/i, "").trim();
  const name = property.params.CN?.trim();
  return name && name !== address ? `${name} <${address}>` : address;
}

export function parseEvents(data: string, timezone: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  let depth = 0;
  let current: Property[] | null = null;
  for (const line of data.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n")) {
    const property = parseLine(line);
    if (!property) continue;
    if (property.name === "BEGIN") {
      if (current) depth += 1;
      else if (property.value.toUpperCase() === "VEVENT") current = [];
    } else if (property.name === "END") {
      if (current && depth > 0) depth -= 1;
      else if (current) {
        const event = toEvent(current, timezone);
        if (event) events.push(event);
        current = null;
      }
    } else if (current && depth === 0) current.push(property); // Erinnerungen (VALARM) im Termin zählen nicht.
  }
  return events;
}

function toEvent(properties: Property[], timezone: string): CalendarEvent | null {
  const get = (name: string) => properties.find((property) => property.name === name);
  const text = (name: string) => unescapeText(get(name)?.value ?? "").trim();
  const start = parseTime(get("DTSTART"), timezone);
  if (!start) return null;
  const visibility = (get("CLASS")?.value ?? "PUBLIC").trim().toUpperCase();
  const organizer = get("ORGANIZER");
  return {
    title: text("SUMMARY") || "Ohne Titel",
    start,
    end: parseTime(get("DTEND"), timezone) ?? addDuration(start, get("DURATION")?.value),
    location: text("LOCATION"),
    description: text("DESCRIPTION"),
    organizer: organizer ? personName(organizer) : null,
    attendees: properties
      .filter((property) => property.name === "ATTENDEE")
      .map((property) => ({ name: personName(property), status: STATUS[(property.params.PARTSTAT ?? "NEEDS-ACTION").toUpperCase()] ?? null })),
    visibility: visibility === "PUBLIC" ? "public" : visibility === "CONFIDENTIAL" ? "confidential" : "private",
    cancelled: get("STATUS")?.value.trim().toUpperCase() === "CANCELLED",
    recurring: Boolean(get("RECURRENCE-ID") ?? get("RRULE") ?? get("RDATE")),
  };
}

// ---- Schreiben --------------------------------------------------------------------------------------------------

/** Text der KI: Steuerzeichen raus, Sonderzeichen maskiert. So kann kein Text eine eigene Zeile (z.B. ATTENDEE) beginnen. */
const escapeText = (value: string) =>
  value
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[\\;,]/g, (char) => `\\${char}`)
    .replace(/\n/g, "\\n");

/** Zeilen höchstens 75 Bytes lang, Fortsetzung mit Leerzeichen, nie mitten in einem Zeichen. */
function fold(line: string): string {
  const lines: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of line) {
    const length = Buffer.byteLength(char);
    if (bytes + length > 74) {
      lines.push(current);
      current = "";
      bytes = 0;
    }
    current += char;
    bytes += length;
  }
  return [...lines, current].join("\r\n ");
}

const stamp = (at: Date) => at.toISOString().replace(/[-:]|\.\d+/g, "");
export const timeProperty = (name: string, time: EventTime) => (time.allDay ? `${name};VALUE=DATE:${time.date.replace(/-/g, "")}` : `${name}:${stamp(time.at)}`);

/** Zeile für ein Textfeld oder null, wenn es leer ist. */
export const textLine = (name: string, value: string) => (value ? `${name}:${escapeText(value)}` : null);

/**
 * Ändert einzelne Angaben eines gespeicherten Termins, alles andere (Erinnerungen, Farben, Zeitzonen) bleibt, wie es
 * ist. `changes`: Name der Angabe → neue Zeile, null entfernt sie. Nur für Einträge mit genau einem Termin.
 */
export function rewriteEvent(data: string, changes: Record<string, string | null>): string {
  const lines = data.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter(Boolean);
  const sequence = Number(/^SEQUENCE:(\d+)/im.exec(lines.join("\n"))?.[1] ?? 0) + 1;
  const now = stamp(new Date());
  const all: Record<string, string | null> = { ...changes, DTSTAMP: `DTSTAMP:${now}`, "LAST-MODIFIED": `LAST-MODIFIED:${now}`, SEQUENCE: `SEQUENCE:${sequence}` };
  const result: string[] = [];
  let depth = -1;
  for (const line of lines) {
    const begin = /^BEGIN:/i.test(line);
    if (depth < 0) {
      result.push(line);
      if (/^BEGIN:VEVENT$/i.test(line.trim())) {
        depth = 0;
        for (const value of Object.values(all)) if (value) result.push(value);
      }
      continue;
    }
    if (/^END:/i.test(line)) depth -= 1;
    else if (depth === 0 && !begin && /^[A-Za-z0-9-]+/.exec(line)![0].toUpperCase() in all) continue;
    if (begin) depth += 1;
    result.push(line);
  }
  return `${result.map(fold).join("\r\n")}\r\n`;
}

export function writeEvent(event: { uid: string; title: string; start: EventTime; end: EventTime; location: string; description: string }): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//data-town//data-town//DE",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${event.uid}`,
    `DTSTAMP:${stamp(new Date())}`,
    timeProperty("DTSTART", event.start),
    timeProperty("DTEND", event.end),
    `SUMMARY:${escapeText(event.title)}`,
    ...(event.location ? [`LOCATION:${escapeText(event.location)}`] : []),
    ...(event.description ? [`DESCRIPTION:${escapeText(event.description)}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
