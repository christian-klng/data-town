import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nameSegment, uniqueName } from "../http.js";
import {
  attributionFooter,
  UserFacingError,
  type ActionDefinition,
  type ConnectorContext,
  type ConnectorDocument,
  type DiscoveredObject,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
} from "../types.js";
import { cleanEtag, EVENT_CHANGED, NextcloudDav, type DavCalendar } from "./dav.js";
import { formatWhen, localDate, parseEvents, parseInput, shiftDate, rewriteEvent, startOfDay, textLine, timeProperty, writeEvent, type CalendarEvent, type EventTime } from "./ical.js";

/**
 * Kalender der Nextcloud (KONZEPT.md, Abschnitt 8, „Nextcloud-Kalender“), Teil der Nextcloud-Quelle über CalDAV.
 * Jeder Kalender ist ein eigenes, flaches Objekt der Art "calendar"; Ordner- und Kalender-Aktionen sind über
 * `objectKinds` getrennt.
 * - 👁 Kalender auflisten, Termine anzeigen, Termin lesen. Serien löst die Nextcloud selbst auf (expand).
 * - ✏️ Termin anlegen: einzeln, ohne Teilnehmer, mit Fußzeile in der Beschreibung.
 * - ⚡ Termin ändern und löschen: nur mit passender Version, nie Serien, nie Termine mit Teilnehmern (die Nextcloud
 *   könnte E-Mails verschicken), Löschen nur mit Papierkorb.
 * „Privat“ markierte Termine liefert data-town nie, „vertrauliche“ nur als „Belegt“ mit Uhrzeit.
 */

export const CALENDAR_KIND = "calendar";
/** Anfang aller externen Kennungen, damit bei einem Fehler alle Kalender als „nicht geprüft“ gelten können. */
export const CALENDAR_PREFIX = "calendar";

const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
export const MAX_DESCRIPTION = 20_000;
const FALLBACK_TIMEZONE = "Europe/Berlin";

export interface CalendarMeta {
  uri: string;
  writable: boolean;
  publicLink: boolean;
  [key: string]: unknown;
}

const objectKinds = [CALENDAR_KIND];
export const calendarActions: ActionDefinition[] = [
  { id: "calendars.list", label: "Kalender auflisten", level: "read", objectKinds },
  { id: "events.list", label: "Termine anzeigen", level: "read", objectKinds },
  { id: "events.read", label: "Termin lesen", level: "read", objectKinds },
  { id: "events.create", label: "Termin anlegen", level: "draft", objectKinds },
  { id: "events.edit", label: "Termin ändern", level: "execute", objectKinds },
  { id: "events.delete", label: "Termin löschen", level: "execute", objectKinds },
];

export function calendarObjects(calendars: DavCalendar[]): DiscoveredObject[] {
  const taken = new Set<string>();
  return calendars.map((calendar) => ({
    externalId: `${CALENDAR_PREFIX}/${calendar.uri}`,
    kind: CALENDAR_KIND,
    name: uniqueName(nameSegment(calendar.name), calendar.uri, taken),
    metadata: { uri: calendar.uri, writable: calendar.writable, publicLink: calendar.publicLink } satisfies CalendarMeta,
  }));
}

const metaOf = (object: SourceObject) => object.metadata as CalendarMeta;
export const zoneOf = (ctx: ConnectorContext) => ctx.timezone ?? FALLBACK_TIMEZONE;

/** „Privat“ (und jede unbekannte Kennzeichnung, RFC 5545) fällt weg, „vertraulich“ zeigt nur die Zeit. */
export function visible(events: CalendarEvent[]): CalendarEvent[] {
  // Serien: Eine geänderte Ausnahme ohne eigene Kennzeichnung gilt so streng wie die übrigen Termine der Serie.
  const classes = new Set(events.map((event) => event.visibility));
  const strictest = classes.has("private") ? "private" : classes.has("confidential") ? "confidential" : "public";
  if (strictest === "private") return [];
  if (strictest === "public") return events;
  return events.map((event) => ({ ...event, title: "Belegt", location: "", description: "", organizer: null, attendees: [], cancelled: false }));
}

/** Kennung eines Termins: Datei im Kalender, dazu der Beginn. Bei Serien bestimmt er, welcher Termin gemeint ist. */
const eventId = (uri: string, start: EventTime) => `${uri}@${start.allDay ? start.date : start.at.toISOString()}`;

function parseEventId(value: string): { uri: string; start: EventTime } {
  const at = value.lastIndexOf("@");
  const uri = value.slice(0, at);
  const stamp = value.slice(at + 1);
  const invalid = () => new UserFacingError("Ungültige Kennung. Bitte die Kennung aus nextcloud_list_events übernehmen.");
  if (at < 1 || uri.includes("/") || uri === "." || uri === "..") throw invalid();
  if (/^\d{4}-\d{2}-\d{2}$/.test(stamp) && localDate(new Date(`${stamp}T00:00:00Z`), "UTC") === stamp) return { uri, start: { allDay: true, date: stamp } };
  const date = new Date(stamp);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(stamp) || Number.isNaN(date.getTime())) throw invalid();
  return { uri, start: { allDay: false, at: date } };
}

export const instant = (time: EventTime, timezone: string) => (time.allDay ? startOfDay(time.date, timezone) : time.at).getTime();

export function eventLine(event: CalendarEvent, timezone: string): string {
  return [
    `📅 ${formatWhen(event, timezone)}`,
    event.location && `Ort: ${event.location}`,
    event.cancelled && "Abgesagt",
    event.recurring && "Teil einer Serie",
  ]
    .filter(Boolean)
    .join("\n");
}

const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datum als JJJJ-MM-TT");
/** Zeitraum für „Termine anzeigen“ aus `from` und `to`. Abgefragt wird mit einem Tag Rand, weil ganztägige Termine keine Zeitzone haben, genau geschnitten wird mit `contains`. */
export function eventPeriod(input: Record<string, unknown>, timezone: string) {
  const from = input.from ? checkedDate(String(input.from)) : localDate(new Date(), timezone);
  const to = input.to ? checkedDate(String(input.to)) : shiftDate(from, DEFAULT_DAYS);
  if (to < from) throw new UserFacingError("Der letzte Tag liegt vor dem ersten.");
  if (to >= shiftDate(from, MAX_DAYS)) throw new UserFacingError(`Bitte höchstens ${MAX_DAYS} Tage auf einmal abfragen.`);
  const start = startOfDay(from, timezone).getTime();
  const end = startOfDay(shiftDate(to, 1), timezone).getTime();
  return {
    queryFrom: startOfDay(shiftDate(from, -1), timezone),
    queryTo: startOfDay(shiftDate(to, 2), timezone),
    contains(event: CalendarEvent): boolean {
      const begins = instant(event.start, timezone);
      const ends = instant(event.end, timezone);
      return begins < end && (ends > start || (begins === ends && begins === start));
    },
  };
}

/** Parameter für den Zeitraum, für alle Kalender-Quellen gleich. */
export const periodParams = {
  from: dateParam.optional().describe("Erster Tag, z.B. 2027-01-12. Ohne Angabe: heute."),
  to: dateParam.optional().describe(`Letzter Tag (einschließlich), höchstens ${MAX_DAYS} Tage. Ohne Angabe: ${DEFAULT_DAYS} Tage ab dem ersten Tag.`),
};

const calendarParam = z.string().min(1).max(500).describe('Kalender wie in nextcloud_list_calendars, z.B. "Team"');
const eventParam = z.string().min(1).max(1000).describe("Kennung des Termins aus nextcloud_list_events (letzter Teil der Kopfzeile)");
const versionParam = z.string().min(1).max(200).describe("Version aus nextcloud_read_event (Zeile „Version: …“)");
const WHEN = 'Uhrzeit "2027-01-12T10:00" (Ortszeit der Instanz), mit Abweichung "2027-01-12T10:00+01:00", oder nur Datum "2027-01-12" für ganztägig';

export const calendarTools: ToolDefinition[] = [
  {
    name: "nextcloud_list_calendars",
    actionId: "calendars.list",
    title: "Nextcloud: Kalender auflisten",
    description: "Listet die Nextcloud-Kalender, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => ({
        id: `calendar:${object.name}`,
        title: object.name,
        objectExternalId: object.externalId,
        text: `📅 ${object.name}`,
      }));
    },
  },
  {
    name: "nextcloud_list_events",
    actionId: "events.list",
    title: "Nextcloud: Termine anzeigen",
    description:
      "Zeigt Termine eines Zeitraums aus einem oder allen freigegebenen Nextcloud-Kalendern, wahlweise nur mit einem Suchbegriff. Serientermine erscheinen einzeln. Ohne Zeitraum: ab heute die nächsten 30 Tage.",
    inputSchema: {
      calendar: calendarParam.optional().describe("Nur dieser Kalender. Ohne Angabe: alle freigegebenen."),
      ...periodParams,
      query: z.string().min(2).max(200).optional().describe("Nur Termine, die das in Titel, Ort oder Beschreibung enthalten"),
    },
    async run(ctx, input, target) {
      const timezone = zoneOf(ctx);
      const { queryFrom, queryTo, contains } = eventPeriod(input, timezone);
      const wanted = input.calendar ? String(input.calendar).trim().toLowerCase() : null;
      const objects = ("objects" in target ? target.objects : [target.object]).filter((object) => !wanted || object.name.toLowerCase() === wanted);
      const needle = input.query ? String(input.query).toLowerCase() : null;
      const dav = new NextcloudDav(ctx);
      const found: { at: number; document: ConnectorDocument }[] = [];
      for (const object of objects) {
        const files = await dav.queryEvents(metaOf(object).uri, queryFrom, queryTo);
        for (const file of files) {
          for (const event of visible(parseEvents(file.data, timezone))) {
            if (!contains(event)) continue;
            if (needle && ![event.title, event.location, event.description].some((text) => text.toLowerCase().includes(needle))) continue;
            found.push({
              at: instant(event.start, timezone),
              document: { id: eventId(file.uri, event.start), title: event.title, objectExternalId: object.externalId, text: eventLine(event, timezone) },
            });
          }
        }
      }
      return found.sort((a, b) => a.at - b.at || a.document.title.localeCompare(b.document.title, "de")).map((entry) => entry.document);
    },
  },
  {
    name: "nextcloud_read_event",
    actionId: "events.read",
    title: "Nextcloud: Termin lesen",
    description: "Liest einen Termin aus einem freigegebenen Nextcloud-Kalender, mit Beschreibung und Teilnehmern.",
    objectParam: "calendar",
    inputSchema: {
      calendar: calendarParam,
      event: eventParam,
    },
    async run(ctx, input, target) {
      const object = singleCalendar(target);
      const timezone = zoneOf(ctx);
      const { uri, start } = parseEventId(String(input.event));
      const wanted = instant(start, timezone);
      // Ganztägige Termine: mit Rand abfragen, der genaue Tag wird unten verglichen.
      const from = start.allDay ? startOfDay(shiftDate(start.date, -1), timezone) : start.at;
      const to = start.allDay ? startOfDay(shiftDate(start.date, 2), timezone) : new Date(wanted + 1000);
      const file = await new NextcloudDav(ctx).readEvent(metaOf(object).uri, uri, from, to);
      const event = file ? visible(parseEvents(file.data, timezone)).find((entry) => entry.start.allDay === start.allDay && instant(entry.start, timezone) === wanted) : undefined;
      if (!event) throw new UserFacingError("Termin nicht gefunden. Vielleicht wurde er verschoben oder gelöscht, bitte die Termine neu anzeigen.");
      const people = event.attendees.map((person) => `- ${person.name}${person.status ? ` (${person.status})` : ""}`);
      const text = [
        eventLine(event, timezone),
        // Ohne Version lässt sich der Termin nicht ändern: Serien, Termine mit Teilnehmern und vertrauliche.
        file?.etag && !lockReason([event]) && `Version: ${file.etag} (zum Ändern oder Löschen angeben)`,
        event.organizer && `Organisiert von: ${event.organizer}`,
        people.length > 0 && `Teilnehmer:\n${people.join("\n")}`,
        event.description && `\n${event.description.length > MAX_DESCRIPTION ? `${event.description.slice(0, MAX_DESCRIPTION)}\n[… gekürzt]` : event.description}`,
      ];
      return [{ id: eventId(uri, event.start), logRef: `event:${uri}`, title: event.title, objectExternalId: object.externalId, text: text.filter(Boolean).join("\n") }];
    },
  },
  {
    name: "nextcloud_create_event",
    actionId: "events.create",
    title: "Nextcloud: Termin anlegen",
    description: "Legt einen einzelnen neuen Termin in einem Nextcloud-Kalender an, in dem Schreiben freigegeben ist. Ohne Teilnehmer und ohne Wiederholung, Einladungen verschickt data-town nicht.",
    objectParam: "calendar",
    inputSchema: {
      calendar: calendarParam,
      title: z.string().trim().min(1).max(300).describe("Titel des Termins"),
      start: z.string().min(10).max(40).describe(`Beginn: ${WHEN}`),
      end: z.string().min(10).max(40).optional().describe("Ende, gleiche Schreibweise. Ganztägig: der letzte Tag. Ohne Angabe: eine Stunde bzw. ein Tag."),
      location: z.string().max(500).optional().describe("Ort"),
      description: z.string().max(MAX_DESCRIPTION).optional().describe("Beschreibung (Text)"),
    },
    async run(ctx, input, target) {
      const object = singleCalendar(target);
      const timezone = zoneOf(ctx);
      const start = checkedTime(String(input.start), timezone);
      const end = endTime(start, input.end === undefined ? null : checkedTime(String(input.end), timezone), timezone);
      const description = String(input.description ?? "").trim();
      const uid = randomUUID().toUpperCase();
      const uri = `${uid}.ics`;
      const data = writeEvent({
        uid,
        title: String(input.title),
        start,
        end,
        location: String(input.location ?? "").trim(),
        description: `${description ? `${description}\n\n` : ""}${attributionFooter(ctx)}`,
      });
      await new NextcloudDav(ctx).createEvent(metaOf(object).uri, uri, data);
      return [
        {
          id: eventId(uri, start),
          logRef: `event:${uri}`,
          title: String(input.title),
          objectExternalId: object.externalId,
          text: `Angelegt im Kalender ${object.name}: ${formatWhen({ start, end }, timezone)}.`,
        },
      ];
    },
  },
  {
    name: "nextcloud_edit_event",
    actionId: "events.edit",
    title: "Nextcloud: Termin ändern",
    description:
      "Ändert Titel, Zeit, Ort oder Beschreibung eines einzelnen Termins. Nur mit der Version aus nextcloud_read_event. Was fehlt, bleibt unverändert. Serientermine und Termine mit Teilnehmern lassen sich nicht ändern.",
    objectParam: "calendar",
    inputSchema: {
      calendar: calendarParam,
      event: eventParam,
      version: versionParam,
      title: z.string().trim().min(1).max(300).optional().describe("Neuer Titel"),
      start: z.string().min(10).max(40).optional().describe(`Neuer Beginn: ${WHEN}. Ohne neues Ende bleibt die Dauer gleich.`),
      end: z.string().min(10).max(40).optional().describe("Neues Ende, gleiche Schreibweise. Ganztägig: der letzte Tag."),
      location: z.string().max(500).optional().describe("Neuer Ort, leer entfernt ihn"),
      description: z.string().max(MAX_DESCRIPTION).optional().describe("Neue Beschreibung (ersetzt die ganze), leer entfernt sie"),
    },
    async run(ctx, input, target) {
      const object = singleCalendar(target);
      const timezone = zoneOf(ctx);
      const dav = new NextcloudDav(ctx);
      const { uri, event, data, etag } = await changeableEvent(dav, object, input, timezone);
      const changes: Record<string, string | null> = {};
      if (input.title !== undefined) changes.SUMMARY = textLine("SUMMARY", String(input.title));
      if (input.location !== undefined) changes.LOCATION = textLine("LOCATION", String(input.location).trim());
      if (input.description !== undefined) {
        changes.DESCRIPTION = textLine("DESCRIPTION", String(input.description).trim());
        // Zweite, formatierte Fassung der Beschreibung (Outlook): sonst stünde dort weiter der alte Text.
        changes["X-ALT-DESC"] = null;
      }
      let { start, end } = event;
      if (input.start !== undefined || input.end !== undefined) {
        ({ start, end } = newTimes(event, input, timezone));
        // Ein unveränderter Beginn bleibt, wie er gespeichert ist, samt seiner Zeitzone.
        if (input.start !== undefined) changes.DTSTART = timeProperty("DTSTART", start);
        Object.assign(changes, { DTEND: timeProperty("DTEND", end), DURATION: null });
      }
      if (Object.keys(changes).length === 0) throw new UserFacingError("Bitte angeben, was sich ändern soll.");
      const version = await dav.replaceEvent(metaOf(object).uri, uri, rewriteEvent(data, changes), etag);
      return [
        {
          id: eventId(uri, start),
          logRef: `event:${uri}`,
          title: input.title === undefined ? event.title : String(input.title),
          objectExternalId: object.externalId,
          text: `Geändert im Kalender ${object.name}: ${formatWhen({ start, end }, timezone)}.${version ? ` Neue Version: ${version}.` : ""}`,
        },
      ];
    },
  },
  {
    name: "nextcloud_delete_event",
    actionId: "events.delete",
    title: "Nextcloud: Termin löschen",
    description:
      "Verschiebt einen einzelnen Termin in den Papierkorb der Nextcloud. Nur mit der Version aus nextcloud_read_event. Serientermine und Termine mit Teilnehmern lassen sich nicht löschen.",
    objectParam: "calendar",
    inputSchema: { calendar: calendarParam, event: eventParam, version: versionParam },
    async run(ctx, input, target) {
      const object = singleCalendar(target);
      const timezone = zoneOf(ctx);
      const dav = new NextcloudDav(ctx);
      const { uri, event, etag } = await changeableEvent(dav, object, input, timezone);
      if (!(await dav.calendarTrash())) throw new UserFacingError("In der Nextcloud ist der Papierkorb für Termine aus. Löschen ist deshalb nicht möglich.");
      await dav.deleteEvent(metaOf(object).uri, uri, etag);
      return [
        {
          id: eventId(uri, event.start),
          logRef: `event:${uri}`,
          title: event.title,
          objectExternalId: object.externalId,
          text: `Gelöscht: ${formatWhen(event, timezone)}. Der Termin liegt im Papierkorb der Nextcloud.`,
        },
      ];
    },
  },
];

/** Warum sich ein Eintrag nicht ändern oder löschen lässt, sonst null. */
function lockReason(events: CalendarEvent[]): string | null {
  if (events.some((event) => event.visibility !== "public")) return "Vertrauliche Termine lassen sich nicht ändern oder löschen.";
  if (events.length !== 1 || events[0]!.recurring) return "Serientermine lassen sich nur lesen, nicht ändern oder löschen.";
  if (events[0]!.attendees.length > 0) return "Termine mit Teilnehmern lassen sich nicht ändern oder löschen, weil die Nextcloud dabei E-Mails verschicken kann.";
  return null;
}

/** Gespeicherter Termin zum Ändern oder Löschen: geprüft wird die ganze Datei, nicht nur der angezeigte Teil. */
async function changeableEvent(dav: NextcloudDav, object: SourceObject, input: Record<string, unknown>, timezone: string) {
  const { uri } = parseEventId(String(input.event));
  const file = await dav.rawEvent(metaOf(object).uri, uri);
  const events = file ? parseEvents(file.data, timezone) : [];
  // Private Termine gibt es für die KI nicht.
  if (!file || events.length === 0 || events.some((event) => event.visibility === "private")) throw new UserFacingError("Termin nicht gefunden.");
  const reason = lockReason(events);
  if (reason) throw new UserFacingError(reason);
  const expected = cleanEtag(String(input.version));
  if (!expected || !file.etag || expected !== file.etag) throw new UserFacingError(EVENT_CHANGED);
  return { uri, event: events[0]!, data: file.data, etag: file.etag };
}

/** Neue Zeiten. Nur ein neuer Beginn: Die Dauer bleibt, beim Wechsel zu oder von ganztägig ein Tag bzw. eine Stunde. */
function newTimes(event: CalendarEvent, input: Record<string, unknown>, timezone: string): { start: EventTime; end: EventTime } {
  const start = input.start === undefined ? event.start : checkedTime(String(input.start), timezone);
  if (input.end !== undefined) return { start, end: endTime(start, checkedTime(String(input.end), timezone), timezone) };
  if (start.allDay && event.start.allDay && event.end.allDay) {
    const days = Math.round((Date.parse(event.end.date) - Date.parse(event.start.date)) / 86_400_000);
    return { start, end: { allDay: true, date: shiftDate(start.date, days) } };
  }
  if (!start.allDay && !event.start.allDay && !event.end.allDay) {
    return { start, end: { allDay: false, at: new Date(start.at.getTime() + event.end.at.getTime() - event.start.at.getTime()) } };
  }
  return { start, end: endTime(start, null, timezone) };
}

/** Ende zu einem Beginn. Ohne Angabe eine Stunde bzw. ein Tag. Ganztägig ist es intern der Tag danach (RFC 5545). */
function endTime(start: EventTime, given: EventTime | null, timezone: string): EventTime {
  if (given && given.allDay !== start.allDay) throw new UserFacingError("Beginn und Ende bitte beide mit Uhrzeit oder beide nur als Datum angeben.");
  const end: EventTime = start.allDay
    ? { allDay: true, date: shiftDate(given?.allDay ? given.date : start.date, 1) }
    : given && !given.allDay
      ? given
      : { allDay: false, at: new Date(start.at.getTime() + 3_600_000) };
  if (instant(end, timezone) <= instant(start, timezone)) throw new UserFacingError("Das Ende liegt nicht nach dem Beginn.");
  return end;
}

function singleCalendar(target: Parameters<ToolDefinition["run"]>[2]): SourceObject {
  if (!("object" in target)) throw new Error("Werkzeug erwartet einen Kalender.");
  return target.object;
}

function checkedTime(value: string, timezone: string): EventTime {
  const time = parseInput(value.trim(), timezone);
  if (!time) throw new UserFacingError(`„${value}“ ist keine gültige Zeit. Erwartet: ${WHEN}.`);
  return time;
}

export function checkedDate(value: string): string {
  const time = parseInput(value, "UTC");
  if (!time?.allDay) throw new UserFacingError(`„${value}“ ist kein gültiges Datum.`);
  return time.date;
}

/** Papierkorb für Termine: Ohne ihn ist „Termin löschen“ nicht möglich. Gelb nur, wenn „Global“ ⚡ hergibt. */
export async function calendarTrashCheck(ctx: ConnectorContext, dav: NextcloudDav): Promise<HealthCheck> {
  const base = { id: "calendar-trash", label: "Papierkorb für Termine" };
  const off = { status: ctx.source.accessLevel === "execute" ? "yellow" : "green", disables: ["events.delete"] } as const;
  try {
    if (await dav.calendarTrash()) return { ...base, status: "green", message: "Aktiv: Gelöschte Termine landen im Papierkorb der Nextcloud." };
    const reason = "In der Nextcloud ist der Papierkorb für Termine aus";
    return { ...base, ...off, disables: [...off.disables], message: `${reason}. „Termin löschen“ ist deshalb nicht möglich.`, reason };
  } catch (error) {
    return { ...base, ...off, disables: [...off.disables], message: `Nicht lesbar, ob es einen gibt (${error instanceof Error ? error.message : String(error)}).`, reason: "unklar, ob die Nextcloud einen Papierkorb für Termine hat" };
  }
}

/** Zeile „Kalender“ im Zustand der Quelle. Ein Fehler hier betrifft die Ordner nicht. */
export async function calendarCheck(dav: NextcloudDav): Promise<HealthCheck> {
  const base = { id: "calendars", label: "Kalender" } as const;
  try {
    const calendars = await dav.calendars();
    const shared = calendars.filter((calendar) => calendar.shared).length;
    return { ...base, status: "green" as const, message: calendars.length ? `${calendars.length} Kalender (${calendars.length - shared} eigene, ${shared} geteilt).` : "Das Konto sieht keine Kalender." };
  } catch (error) {
    return { ...base, status: "yellow" as const, message: `Kalender gerade nicht lesbar (${error instanceof Error ? error.message : String(error)}).` };
  }
}
