import { z } from "zod";
import { CALENDAR_KIND, eventLine, eventPeriod, instant, MAX_DESCRIPTION, periodParams, visible, zoneOf } from "../nextcloud/calendar.js";
import { UserFacingError, type ActionDefinition, type ConnectorDocument, type SourceObject, type ToolDefinition } from "../types.js";
import { findEvents, getEvent, inMailbox, type FolderMeta } from "./ews.js";

/**
 * Kalender aus Exchange (KONZEPT.md, Abschnitt 8, „Exchange (eigener Server)“), nur 👁, mit denselben Regeln wie beim
 * Nextcloud-Kalender: „Privat“ markierte Termine liefert data-town nie, „vertrauliche“ nur als „Belegt“ mit Uhrzeit.
 */

const objectKinds = [CALENDAR_KIND];
export const exchangeCalendarActions: ActionDefinition[] = [
  { id: "calendars.list", label: "Kalender auflisten", level: "read", objectKinds },
  { id: "events.list", label: "Termine anzeigen", level: "read", objectKinds },
  { id: "events.read", label: "Termin lesen", level: "read", objectKinds },
];

const metaOf = (object: SourceObject) => object.metadata as FolderMeta;
const calendarParam = z.string().min(1).max(500).describe('Kalender wie in exchange_list_calendars, z.B. "anna@firma.de/Kalender"');

export const exchangeCalendarTools: ToolDefinition[] = [
  {
    name: "exchange_list_calendars",
    actionId: "calendars.list",
    title: "Exchange: Kalender auflisten",
    description: "Listet die Kalender aus Exchange, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => ({ id: `calendar:${object.name}`, title: object.name, objectExternalId: object.externalId, text: `📅 ${object.name}` }));
    },
  },
  {
    name: "exchange_list_events",
    actionId: "events.list",
    title: "Exchange: Termine anzeigen",
    description:
      "Zeigt Termine eines Zeitraums aus einem oder allen freigegebenen Exchange-Kalendern, wahlweise nur mit einem Suchbegriff. Serientermine erscheinen einzeln. Ohne Zeitraum: ab heute die nächsten 30 Tage.",
    inputSchema: {
      calendar: calendarParam.optional().describe("Nur dieser Kalender. Ohne Angabe: alle freigegebenen."),
      ...periodParams,
      query: z.string().min(2).max(200).optional().describe("Nur Termine, die das in Titel oder Ort enthalten"),
    },
    async run(ctx, input, target) {
      const timezone = zoneOf(ctx);
      const { queryFrom, queryTo, contains } = eventPeriod(input, timezone);
      const wanted = input.calendar ? String(input.calendar).trim().toLowerCase() : null;
      const objects = ("objects" in target ? target.objects : [target.object]).filter((object) => !wanted || object.name.toLowerCase() === wanted);
      const needle = input.query ? String(input.query).toLowerCase() : null;
      const found: { at: number; document: ConnectorDocument }[] = [];
      for (const object of objects) {
        const { login, folderId } = metaOf(object);
        const events = await inMailbox(ctx, login, () => findEvents(ctx, login, folderId, queryFrom, queryTo, timezone));
        for (const { id, ...details } of events) {
          for (const event of visible([details])) {
            if (!contains(event)) continue;
            if (needle && ![event.title, event.location].some((text) => text.toLowerCase().includes(needle))) continue;
            found.push({ at: instant(event.start, timezone), document: { id, title: event.title, objectExternalId: object.externalId, text: `${eventLine(event, timezone)}\nKennung: ${id}` } });
          }
        }
      }
      return found.sort((a, b) => a.at - b.at || a.document.title.localeCompare(b.document.title, "de")).map((entry) => entry.document);
    },
  },
  {
    name: "exchange_read_event",
    actionId: "events.read",
    title: "Exchange: Termin lesen",
    description: "Liest einen Termin aus einem freigegebenen Exchange-Kalender, mit Beschreibung und Teilnehmern.",
    objectParam: "calendar",
    inputSchema: {
      calendar: calendarParam,
      event: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9+/=_-]{16,1000}$/, "Kennung des Termins wie bei exchange_list_events")
        .describe("Kennung des Termins aus exchange_list_events"),
    },
    async run(ctx, input, target) {
      const { object } = target as { object: SourceObject };
      const timezone = zoneOf(ctx);
      const { login, folderId } = metaOf(object);
      const found = await inMailbox(ctx, login, () => getEvent(ctx, login, folderId, String(input.event), timezone));
      const event = found && visible([found])[0];
      if (!event) throw new UserFacingError("Termin nicht gefunden. Vielleicht wurde er verschoben oder gelöscht, bitte die Termine neu anzeigen.");
      const people = event.attendees.map((person) => `- ${person.name}${person.status ? ` (${person.status})` : ""}`);
      const text = [
        eventLine(event, timezone),
        event.organizer && `Organisiert von: ${event.organizer}`,
        people.length > 0 && `Teilnehmer:\n${people.join("\n")}`,
        event.description && `\n${event.description.length > MAX_DESCRIPTION ? `${event.description.slice(0, MAX_DESCRIPTION)}\n[… gekürzt]` : event.description}`,
      ];
      return [{ id: found.id, logRef: `event:${found.id}`, title: event.title, objectExternalId: object.externalId, text: text.filter(Boolean).join("\n") }];
    },
  },
];
