import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { formatWhen, parseEvents, parseInput, rewriteEvent, startOfDay, writeEvent } from "../src/connectors/nextcloud/ical.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";
import { connectMcp } from "./mcp-client.js";

/** Nextcloud-Kalender (KONZEPT.md, Abschnitt 8): eigene Objekte neben den Ordnern, lesen und anlegen. */

const BERLIN = "Europe/Berlin";

describe("iCalendar", () => {
  it("rechnet Ortszeit um, auch im Sommer und an den Tagen der Zeitumstellung", () => {
    const at = (value: string) => {
      const time = parseInput(value, BERLIN);
      return time && !time.allDay ? time.at.toISOString() : time;
    };
    expect(at("2027-01-12T10:00")).toBe("2027-01-12T09:00:00.000Z");
    expect(at("2027-07-12T10:00")).toBe("2027-07-12T08:00:00.000Z");
    expect(at("2027-03-28T03:30")).toBe("2027-03-28T01:30:00.000Z");
    expect(at("2027-01-12T10:00:00-05:00")).toBe("2027-01-12T15:00:00.000Z");
    expect(at("2027-01-12")).toEqual({ allDay: true, date: "2027-01-12" });
    for (const wrong of ["2027-02-31", "2027-01-12T25:00", "morgen", "2027-01-12 10:00"]) expect(at(wrong), wrong).toBeNull();
    expect(startOfDay("2027-10-31", BERLIN).toISOString()).toBe("2027-10-30T22:00:00.000Z");
    expect(startOfDay("2027-11-01", BERLIN).toISOString()).toBe("2027-10-31T23:00:00.000Z");
  });

  it("schreibt Text so, dass er keine eigene Zeile beginnen kann, und liest ihn unverändert zurück", () => {
    const title = "Müller; Meier, \\ Söhne 🎉 ".repeat(8).trim();
    const description = "Zeile 1\r\nATTENDEE:mailto:x@extern.test\rEND:VEVENT\u2028BEGIN:VEVENT\u0000";
    const start = parseInput("2027-01-12T10:00", BERLIN)!;
    const data = writeEvent({ uid: "A", title, start, end: parseInput("2027-01-12T11:00", BERLIN)!, location: "Raum 1", description });
    expect(data.split("\r\n").every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
    expect(data.split(/\r\n|\r|\n/).filter((line) => /^(ATTENDEE|BEGIN:VEVENT|END:VEVENT)/.test(line))).toEqual(["BEGIN:VEVENT", "END:VEVENT"]);
    const [event] = parseEvents(data, BERLIN);
    expect(event).toMatchObject({ title, location: "Raum 1", attendees: [], description: "Zeile 1\nATTENDEE:mailto:x@extern.test\nEND:VEVENT\nBEGIN:VEVENT" });
    expect(formatWhen(event!, BERLIN)).toBe("Di 2027-01-12 10:00 bis 11:00 (Europe/Berlin)");
  });

  it("ändert nur Angaben des Termins selbst, auch bei umbrochenen Zeilen", () => {
    const data = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "SEQUENCE:4", "DESCRIPTION:eins", " zwei", "BEGIN:VALARM", "DESCRIPTION:Alarm", "END:VALARM", "SUMMARY:A", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
    const result = rewriteEvent(data, { DESCRIPTION: null });
    expect(result).not.toContain("eins");
    for (const part of ["SEQUENCE:5", "DESCRIPTION:Alarm", "SUMMARY:A"]) expect(result).toContain(part);
    expect(result.match(/SEQUENCE/g)).toHaveLength(1);
  });

  it("liest Dauer, Anführungszeichen, Erinnerungen und unbekannte Kennzeichnungen richtig", () => {
    const lines = ["BEGIN:VEVENT", "DTSTART:20270112T090000Z", "DURATION:PT1H30M", 'ATTENDEE;CN="Meier; Max: GF";PARTSTAT=DECLINED:mailto:max@firma.test', "CLASS:X-GEHEIM"];
    const [event] = parseEvents([...lines, "BEGIN:VALARM", "DESCRIPTION:Erinnerung", "END:VALARM", "SUMMARY:A", "END:VEVENT"].join("\r\n"), BERLIN);
    expect(event).toMatchObject({ title: "A", description: "", visibility: "private", attendees: [{ name: "Meier; Max: GF <max@firma.test>", status: "abgesagt" }] });
    expect(formatWhen(event!, BERLIN)).toContain("10:00 bis 11:30");
  });
});

const sql = testDb();
let cloud: FakeNextcloud;
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: string, name: string): Promise<void> {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, cookie: people[who]!.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

const text = (result: Record<string, unknown>) => (result.content as { text: string }[]).map((part) => part.text).join("\n\n");
const single = (start: string, end: string, ...lines: string[]) => [{ start, end, lines: [`DTSTART:${start}`, `DTEND:${end}`, ...lines] }];

beforeAll(async () => {
  cloud = await startFakeNextcloud();
  cloud.add("Team", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Team/Gehaltsliste.md", { content: "geheim", permissions: "RGDNVW" });
  cloud.add("Projekte", { dir: true, permissions: "RGDNVCK" });
  cloud.add("Projekte/Plan.md", { content: "Plan", permissions: "RGDNVW" });
  const { calendars } = cloud.state;
  calendars.set("team_shared_by_anna", {
    name: "Team",
    owner: "anna",
    writable: true,
    published: true,
    events: new Map([
      ["normal.ics", single("20270112T090000Z", "20270112T100000Z", "SUMMARY:Planung", "LOCATION:Raum 1", "DESCRIPTION:Bitte Zahlen mitbringen", "ORGANIZER;CN=Anna:mailto:anna@firma.test", "ATTENDEE;CN=Max;PARTSTAT=ACCEPTED:mailto:max@extern.test")],
      ["privat.ics", single("20270112T110000Z", "20270112T120000Z", "SUMMARY:Arzttermin", "CLASS:PRIVATE")],
      ["vertraulich.ics", single("20270112T130000Z", "20270112T140000Z", "SUMMARY:Verkauf der Firma", "DESCRIPTION:Notar", "CLASS:CONFIDENTIAL")],
      ["ganztag.ics", [{ start: "20270113T000000Z", end: "20270114T000000Z", lines: ["DTSTART;VALUE=DATE:20270113", "DTEND;VALUE=DATE:20270114", "SUMMARY:Messe"] }]],
      ["serie.ics", ["04", "11"].map((day) => ({ start: `202701${day}T080000Z`, end: `202701${day}T083000Z`, lines: [`DTSTART:202701${day}T080000Z`, `DTEND:202701${day}T083000Z`, `RECURRENCE-ID:202701${day}T080000Z`, `SUMMARY:Jour fixe ${day}`] }))],
    ]),
  });
  calendars.set("projekte", { name: "Projekte", writable: true, events: new Map([["x.ics", single("20270112T090000Z", "20270112T100000Z", "SUMMARY:Interna")]]) });
  calendars.set("lesen_shared_by_anna", { name: "Nur lesen", owner: "anna", writable: false, events: new Map() });
  calendars.set("personal-uri", { name: "Personalgespräche", writable: true, events: new Map() });
  calendars.set("contact_birthdays", { name: "Geburtstage", writable: false, events: new Map() });
  calendars.set("aufgaben", { name: "Aufgaben", writable: true, components: ["VTODO"], events: new Map() });
  calendars.set("abo", { name: "Feiertage", writable: false, type: "subscribed", events: new Map() });
  calendars.set("weg", { name: "Gelöscht", writable: true, type: "deleted", events: new Map() });

  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("paula", "pruefer", "Paula Prüferin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
});

afterAll(async () => {
  await app.close();
  await cloud.close();
  await sql.end();
});

describe("Nextcloud-Kalender", () => {
  let sourceId = "";
  let client: Client;
  const call = async (name: string, args: Record<string, unknown> = {}) => text(await client.callTool({ name, arguments: args }));
  const objects = async () => {
    const city = await api("anna", "GET", "/api/city");
    return city.json.sources.find((source: { id: string }) => source.id === sourceId).objects as Record<string, any>[];
  };
  const healthCheck = async (id: string) => {
    const city = await api("anna", "GET", "/api/city");
    const source = city.json.sources.find((entry: { id: string }) => entry.id === sourceId);
    return source.healthChecks.find((check: { id: string }) => check.id === id);
  };
  const find = async (kind: string, name: string) => (await objects()).find((object) => object.kind === kind && object.name === name)!;
  const classify = (id: string, classification: string) => api("anna", "POST", "/api/admin/objects/classify", { ids: [id], classification });
  const grant = (id: string, level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: id, level });

  it("übernimmt eigene und geteilte Kalender als ⬜, ohne Geburtstage, Aufgaben, Abos und Gelöschtes", async () => {
    const created = await api("anna", "POST", "/api/admin/sources/nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD, accessLevel: "draft" });
    expect(created.status).toBe(200);
    sourceId = created.json.source.id;
    await api("anna", "PUT", `/api/admin/sources/${sourceId}/access`, { level: "execute" });
    expect((await api("paula", "POST", `/api/admin/sources/${sourceId}/access/approve`)).status).toBe(200);
    const check = created.json.source.healthChecks.find((entry: { id: string }) => entry.id === "calendars");
    expect(check).toMatchObject({ status: "green", message: "4 Kalender (2 eigene, 2 geteilt)." });
    const calendars = (await objects()).filter((object) => object.kind === "calendar");
    expect(calendars.map((object) => object.name).sort()).toEqual(["Nur lesen", "Personalgespräche", "Projekte", "Team"]);
    expect(calendars.every((object) => object.classification === "unclassified" && !object.parentId)).toBe(true);
    expect(await find("calendar", "Team")).toMatchObject({ suggestion: "personal", publicNote: "Öffentlicher Link in der Nextcloud" });
    expect(await find("calendar", "Personalgespräche")).toMatchObject({ suggestion: "blocked", publicNote: null });
    expect(await find("folder", "Projekte")).toMatchObject({ suggestion: null });
  });

  it("gibt ✏️ und ⚡ nur her, wo das Konto schreiben darf", async () => {
    // Gleiche Namen, umgekehrt freigegeben: Kalender „Team“ und Ordner „Projekte“ ja, Ordner „Team“ und Kalender „Projekte“ nein.
    await classify((await find("calendar", "Team")).id, "personal");
    await classify((await find("folder", "Projekte")).id, "internal");
    await classify((await find("folder", "Team")).id, "blocked");
    await classify((await find("calendar", "Projekte")).id, "blocked");
    await classify((await find("calendar", "Nur lesen")).id, "personal");
    const team = await find("calendar", "Team");
    expect(team).toMatchObject({ canRead: true, canWrite: true, canExecute: true });
    expect(await find("calendar", "Nur lesen")).toMatchObject({ canRead: true, canWrite: false, canExecute: false, writeReason: "in der Nextcloud nur lesend geteilt" });
    expect((await grant(team.id, "execute")).status).toBe(200);
    expect((await grant((await find("folder", "Projekte")).id, "execute")).status).toBe(200);
    expect((await grant((await find("calendar", "Nur lesen")).id, "read")).status).toBe(200);

    const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude", template: "read_draft_execute" });
    const mcpId = mcp.json.mcp.id;
    expect((await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`)).status).toBe(200);
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
      const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
      return decision.json.redirectTo as string;
    }));
  });

  it("trennt gleichnamige Ordner und Kalender in beide Richtungen", async () => {
    expect(await call("nextcloud_list_calendars")).toContain("📅 Team");
    expect(await call("nextcloud_list_calendars")).not.toContain("Projekte");
    expect(await call("nextcloud_list_folders")).not.toContain("Team");
    expect(await call("nextcloud_list_files", { path: "Team" })).toContain("Nicht gefunden");
    expect(await call("nextcloud_read_file", { path: "Team/Gehaltsliste.md" })).toContain("Nicht gefunden");
    expect(await call("nextcloud_search", { query: "Gehalt" })).toContain("Keine Ergebnisse");
    expect(await call("nextcloud_read_file", { path: "Projekte/Plan.md" })).toContain("Plan");
    expect(await call("nextcloud_read_event", { calendar: "Projekte", event: "x.ics@2027-01-12T09:00:00.000Z" })).toContain("Nicht gefunden");
    expect(await call("nextcloud_create_event", { calendar: "Projekte", title: "X", start: "2027-01-12" })).toContain("Nicht gefunden");
    expect(await call("nextcloud_list_events", { from: "2027-01-01" })).not.toContain("Interna");
  });

  it("zeigt Termine eines Zeitraums, private nie und vertrauliche nur als „Belegt“", async () => {
    const all = await call("nextcloud_list_events", { from: "2027-01-01", to: "2027-01-31" });
    const order = ["Jour fixe 04", "Jour fixe 11", "Planung", "Belegt", "Messe"].map((title) => all.indexOf(`Titel: ${title}`));
    expect(order.every((position, index) => position >= 0 && (index === 0 || position > order[index - 1]!))).toBe(true);
    expect(all).toContain("Di 2027-01-12 10:00 bis 11:00 (Europe/Berlin)");
    expect(all).toContain("Mi 2027-01-13, ganztägig");
    expect(all).toContain("Teil einer Serie");
    for (const secret of ["Arzttermin", "privat.ics", "Verkauf", "Notar"]) expect(all).not.toContain(secret);
    const day = await call("nextcloud_list_events", { calendar: "Team", from: "2027-01-13", to: "2027-01-13" });
    expect(day).toContain("Messe");
    expect(day).not.toContain("Planung");
    expect(await call("nextcloud_list_events", { from: "2027-01-14", to: "2027-01-14" })).toContain("Keine Ergebnisse");
    expect(await call("nextcloud_list_events", { from: "2027-01-01", query: "zahlen" })).toContain("Planung");
    expect(await call("nextcloud_list_events", { from: "2027-01-01", query: "Verkauf" })).toContain("Keine Ergebnisse");
    expect(await call("nextcloud_list_events", { from: "2027-01-01", to: "2028-06-01" })).toContain("höchstens 366 Tage");
    expect(await call("nextcloud_list_events", { from: "2027-02-31" })).toContain("kein gültiges Datum");
  });

  it("liest einen Termin mit Beschreibung und Teilnehmern, bei Serien genau den gemeinten", async () => {
    const event = await call("nextcloud_read_event", { calendar: "Team", event: "normal.ics@2027-01-12T09:00:00.000Z" });
    for (const part of ["Raum 1", "Anna <anna@firma.test>", "Max <max@extern.test> (zugesagt)", "Bitte Zahlen mitbringen"]) expect(event).toContain(part);
    expect(await call("nextcloud_read_event", { calendar: "Team", event: "serie.ics@2027-01-11T08:00:00.000Z" })).toContain("Jour fixe 11");
    expect(await call("nextcloud_read_event", { calendar: "Team", event: "ganztag.ics@2027-01-13" })).toContain("Messe");
    expect(await call("nextcloud_read_event", { calendar: "Team", event: "privat.ics@2027-01-12T11:00:00.000Z" })).toContain("nicht gefunden");
    expect(await call("nextcloud_read_event", { calendar: "Team", event: "vertraulich.ics@2027-01-12T13:00:00.000Z" })).not.toMatch(/Verkauf|Notar/);
    expect(await call("nextcloud_read_event", { calendar: "Team", event: "../projekte/x.ics@2027-01-12T09:00:00.000Z" })).toContain("Ungültige Kennung");
  });

  it("legt Termine mit Kennzeichnung an, nur in Kalendern mit ✏️", async () => {
    const created = await call("nextcloud_create_event", { calendar: "Team", title: "Rückblick", start: "2027-01-20T14:00", description: "Agenda", location: "Raum 2" });
    expect(created).toContain("Mi 2027-01-20 14:00 bis 15:00 (Europe/Berlin)");
    const events = await call("nextcloud_list_events", { from: "2027-01-20", to: "2027-01-20" });
    const id = /· (\S+\.ics@\S+)\]/.exec(events)![1]!;
    const read = await call("nextcloud_read_event", { calendar: "Team", event: id });
    expect(read).toContain("Agenda\n\nÜber Data Town erstellt für Ben Mitarbeiter · MCP Claude");
    expect(await call("nextcloud_create_event", { calendar: "Team", title: "Urlaub", start: "2027-02-01", end: "2027-02-03" })).toContain("Mo 2027-02-01 bis Mi 2027-02-03, ganztägig");
    expect(await call("nextcloud_create_event", { calendar: "Team", title: "X", start: "2027-02-01T10:00", end: "2027-02-01T09:00" })).toContain("nicht nach dem Beginn");
    expect(await call("nextcloud_create_event", { calendar: "Team", title: "X", start: "2027-02-01T10:00", end: "2027-02-01" })).toContain("beide");
    expect(await call("nextcloud_create_event", { calendar: "Nur lesen", title: "X", start: "2027-02-01" })).toContain("nur lesend geteilt");
    expect(cloud.state.calendars.get("team_shared_by_anna")!.events.size).toBe(7);
  });

  it("ändert Termine nur mit passender Version und lässt den Rest unberührt", async () => {
    const { events } = cloud.state.calendars.get("team_shared_by_anna")!;
    const lines = ["DTSTART;TZID=Europe/Berlin:20270210T100000", "DTEND;TZID=Europe/Berlin:20270210T104500", "SUMMARY:Alt", "COLOR:red", "X-ALT-DESC:<b>alt</b>", "DESCRIPTION:alt", "BEGIN:VALARM", "DESCRIPTION:Erinnerung", "END:VALARM"];
    events.set("aendern.ics", [{ start: "20270210T090000Z", end: "20270210T094500Z", lines }]);
    const stored = () => events.get("aendern.ics")![0]!.lines.join("\n");
    const versionOf = async (event: string) => /Version: (\S+)/.exec(await call("nextcloud_read_event", { calendar: "Team", event }))?.[1] ?? "";
    let event = "aendern.ics@2027-02-10T09:00:00.000Z";
    const old = await versionOf(event);
    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: old })).toContain("was sich ändern soll");
    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: old, title: "Neu", description: "neu" })).toContain("10:00 bis 10:45");
    expect(stored()).toContain("DTSTART;TZID=Europe/Berlin:20270210T100000");
    for (const kept of ["COLOR:red", "DESCRIPTION:Erinnerung", "SUMMARY:Neu", "DESCRIPTION:neu", "SEQUENCE:1"]) expect(stored()).toContain(kept);
    for (const gone of ["SUMMARY:Alt", "X-ALT-DESC"]) expect(stored()).not.toContain(gone);

    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: old, title: "Veraltet" })).toContain("inzwischen geändert");
    expect(await call("nextcloud_delete_event", { calendar: "Team", event, version: old })).toContain("inzwischen geändert");
    expect(stored()).toContain("SUMMARY:Neu");
    // Neuer Beginn: Die Dauer bleibt. Ganztägig ohne Ende: ein Tag.
    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: await versionOf(event), start: "2027-02-11T14:00" })).toContain("14:00 bis 14:45");
    event = "aendern.ics@2027-02-11T13:00:00.000Z";
    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: await versionOf(event), end: "2027-02-11T13:00" })).toContain("nicht nach dem Beginn");
    expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: await versionOf(event), start: "2027-02-12" })).toContain("Fr 2027-02-12, ganztägig");
  });

  it("löscht nur in den Papierkorb", async () => {
    const event = "aendern.ics@2027-02-12";
    const version = /Version: (\S+)/.exec(await call("nextcloud_read_event", { calendar: "Team", event }))![1]!;
    cloud.state.calendarTrash = false;
    expect(await call("nextcloud_delete_event", { calendar: "Team", event, version })).toContain("Papierkorb für Termine aus");
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(await healthCheck("calendar-trash")).toMatchObject({ status: "yellow" });
    // Nach der Prüfung wird das Werkzeug gar nicht mehr angeboten.
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("nextcloud_delete_event");
    cloud.state.calendarTrash = true;
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(await healthCheck("calendar-trash")).toMatchObject({ status: "green" });
    expect(cloud.state.deletedEvents).toEqual([]);
    expect(await call("nextcloud_delete_event", { calendar: "Team", event, version })).toContain("liegt im Papierkorb");
    expect(cloud.state.deletedEvents).toEqual(["aendern.ics"]);
  });

  it("rührt Serien, Termine mit Teilnehmern, private und vertrauliche nicht an", async () => {
    const before = cloud.requests.length;
    const cases: [string, string][] = [
      ["serie.ics@2027-01-04T08:00:00.000Z", "Serientermine"],
      ["normal.ics@2027-01-12T09:00:00.000Z", "Teilnehmern"],
      ["vertraulich.ics@2027-01-12T13:00:00.000Z", "Vertrauliche"],
      ["privat.ics@2027-01-12T11:00:00.000Z", "Termin nicht gefunden"],
    ];
    for (const [event, reason] of cases) {
      expect(await call("nextcloud_read_event", { calendar: "Team", event }), event).not.toContain("Version:");
      expect(await call("nextcloud_edit_event", { calendar: "Team", event, version: "x", title: "X" }), event).toContain(reason);
      expect(await call("nextcloud_delete_event", { calendar: "Team", event, version: "x" }), event).toContain(reason);
    }
    expect(await call("nextcloud_delete_event", { calendar: "Projekte", event: "x.ics@2027-01-12T09:00:00.000Z", version: "x" })).toContain("Nicht gefunden");
    expect(cloud.requests.slice(before).filter((request) => /^(PUT|DELETE)/.test(request))).toEqual([]);
  });

  it("protokolliert nur Kennungen, keine Titel und Suchbegriffe", async () => {
    const rows = await sql<{ details: Record<string, unknown> }[]>`select details from audit_log where action = 'mcp.tool_call'`;
    const log = JSON.stringify(rows.map((row) => row.details));
    expect(log).toContain("event:normal.ics");
    for (const secret of ["Planung", "zahlen", "Rückblick", "Agenda", "max@extern.test"]) expect(log).not.toContain(secret);
  });

  it("lässt beim Umbenennen eines Ordners den gleichnamigen Kalender in Ruhe", async () => {
    expect(await call("nextcloud_rename_folder", { path: "Projekte", new_name: "Vorhaben" })).toContain("Vorhaben");
    const names = (await objects()).map((object) => `${object.kind}:${object.name}`);
    expect(names).toContain("folder:Vorhaben");
    expect(names).toContain("calendar:Projekte");
  });

  it("markiert Kalender nicht als verschwunden, wenn sie einmal nicht lesbar sind", async () => {
    cloud.state.calendarsBroken = true;
    const synced = await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(synced.json.result).toMatchObject({ missing: [], error: null });
    expect(await healthCheck("calendars")).toMatchObject({ status: "yellow" });
    expect((await find("calendar", "Team")).missing).toBe(false);
    cloud.state.calendarsBroken = false;
    cloud.state.calendars.delete("lesen_shared_by_anna");
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`)).json.result).toMatchObject({ missing: ["Nur lesen"] });
    expect(await healthCheck("calendars")).toMatchObject({ status: "green" });
  });
});
