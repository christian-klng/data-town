import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { queryString } from "../src/connectors/exchange/ews.js";
import { escapeXml, parseXml } from "../src/connectors/xml.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { EX_PASSWORD, EX_USER, exFolder, exMail, startFakeExchange, type FakeExchange, type FakeExchangeEvent } from "./fake-exchange.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";

/** M15 „Exchange“: Mail und Kalender nur lesend, Ende-zu-Ende gegen einen nachgebauten EWS-Server und mit echtem MCP-Client. */

const sql = testDb();
let exchange: FakeExchange;
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: "admin" | "mitarbeiter", name: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base, cookie: people[who]!.cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

const text = (result: Record<string, unknown>) => JSON.stringify(result.content);
const offer = exMail({ subject: "Angebotsentwurf & Preise", body: "Hallo Ben, wir brauchen ein <Angebot>.", received: "2026-10-20T08:00:00Z" });
const prices = exMail({
  subject: "Preisliste",
  body: "Anbei die Preise.",
  from: { name: "Eva", address: "eva@kunde.test" },
  received: "2026-10-22T08:00:00Z",
  read: true,
  flagged: true,
  attachments: [
    { id: "ATTACHMENTpreise", name: "preise.csv", type: "text/csv", content: Buffer.from("Artikel;Preis\nBeratung;120") },
    { id: "ATTACHMENTlogo", name: "logo.png", type: "image/png", content: Buffer.from("PNG") },
  ],
});
const secret = exMail({ subject: "Befund", body: "Vertraulich vom Arzt.", received: "2026-10-21T08:00:00Z" });

const event = (key: string, input: Omit<FakeExchangeEvent, "id">): FakeExchangeEvent => ({ id: `AAMkADk5EVENT${key}/+AAAAAAAA=`, ...input });
const EVENTS = {
  meeting: event("treffen", {
    subject: "Projekt Leuchtturm",
    start: "2027-01-12T09:00:00Z",
    end: "2027-01-12T10:00:00Z",
    location: "Raum 3",
    body: "Agenda: Budget",
    organizer: "Ben Mitarbeiter",
    attendees: [{ name: "Eva", address: "eva@kunde.test", response: "Accept" }, { name: "Max", address: "max@kunde.test", response: "NoResponseReceived" }],
  }),
  // Ganztägig 13.01. in Berlin, und derselbe Tag, angelegt in London.
  allDay: event("messe", { subject: "Messe", start: "2027-01-12T23:00:00Z", end: "2027-01-13T23:00:00Z", allDay: true }),
  allDayLondon: event("feiertag", { subject: "Feiertag London", start: "2027-01-13T00:00:00Z", end: "2027-01-14T00:00:00Z", allDay: true }),
  series1: event("serie1", { subject: "Jour fixe", start: "2027-01-14T08:00:00Z", end: "2027-01-14T08:30:00Z", type: "Occurrence" }),
  series2: event("serie2", { subject: "Jour fixe", start: "2027-01-21T08:00:00Z", end: "2027-01-21T08:30:00Z", type: "Exception" }),
  private: event("privat", { subject: "Zahnarzt", start: "2027-01-12T14:00:00Z", end: "2027-01-12T15:00:00Z", sensitivity: "Private", body: "Wurzel" }),
  personal: event("persoenlich", { subject: "Scheidungsanwalt", start: "2027-01-12T15:00:00Z", end: "2027-01-12T16:00:00Z", sensitivity: "Personal", body: "Akte" }),
  confidential: event("vertraulich", { subject: "Übernahme Beta", start: "2027-01-12T16:00:00Z", end: "2027-01-12T17:00:00Z", sensitivity: "Confidential", body: "Kaufpreis", location: "Notar" }),
};
const deleted = event("geloescht", { subject: "Therapie", start: "2027-01-12T18:00:00Z", end: "2027-01-12T19:00:00Z", sensitivity: "Private", body: "Sitzung" });

beforeAll(async () => {
  exchange = await startFakeExchange();
  exchange.mailboxes.set("ben@firma.test", {
    impersonate: true,
    folders: [
      exFolder("AAFolderPosteingang=", "Posteingang", { distinguished: "inbox", mails: [offer, prices] }),
      // Kennungen, die sich nur in der Großschreibung unterscheiden, wie im Original.
      exFolder("AAFolderKunden=", "Kunden", { parent: "AAFolderPosteingang=", mails: [] }),
      exFolder("AAFolderkunden=", "Privat", { mails: [secret] }),
      exFolder("AAFolderEntwuerfe=", "Entwürfe", { distinguished: "drafts" }),
      exFolder("AAFolderKalender=", "Kalender", { cls: "IPF.Appointment", events: Object.values(EVENTS) }),
      exFolder("AAFolderKalenderTeam=", "Team", { parent: "AAFolderKalender=", cls: "IPF.Appointment", events: [event("team", { subject: "Teamtag", start: "2027-01-12T07:00:00Z", end: "2027-01-12T08:00:00Z" })] }),
      exFolder("AAFolderGeburtstage=", "Geburtstage", { cls: "IPF.Appointment.Birthday" }),
      exFolder("AAFolderPapierkorb=", "Papierkorb", { distinguished: "deleteditems", mails: [exMail({ subject: "Alte Mail", body: "Weg damit." })], events: [deleted] }),
      exFolder("AAFolderAltKalender=", "Alter Kalender", { parent: "AAFolderPapierkorb=", cls: "IPF.Appointment" }),
      exFolder("AAFolderKontakte=", "Kontakte", { cls: "IPF.Contact" }),
      exFolder("AAFolderIntern=", "Conversation Action Settings", { cls: "IPF.Configuration", hidden: true }),
      exFolder("AAFolderSlash1=", "A/B"),
      exFolder("AAFolderSlash2=", "A-B"),
    ],
  });
  exchange.mailboxes.set("info@firma.test", { impersonate: true, folders: [exFolder("AAFolderInfo=", "Posteingang", { distinguished: "inbox" })] });
  // Es gibt das Postfach, das Dienstkonto darf es aber nicht erreichen.
  exchange.mailboxes.set("mia@firma.test", { impersonate: false, folders: [] });

  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
  await person("mia", "mitarbeiter", "Mia Mitarbeiterin");
});

afterAll(async () => {
  await app.close();
  await exchange.close();
  await sql.end();
});

describe("Suchtext für Exchange", () => {
  it("sucht einfache Wörter am Wortanfang und alles andere als feste Zeichenfolge", () => {
    expect(queryString({ from: "max@kunde.test", subject: "Angebot Website" })).toBe('from:("max@kunde.test") AND subject:(angebot website)');
    expect(queryString({ unread: true })).toBe("");
  });
  it("lässt keine Suchsprache durch", () => {
    expect(queryString({ text: 'x" OR subject:geheim NOT (y)' })).toBe('(x or "subject:geheim" not "(y)")');
    expect(queryString({ subject: '"" * -' })).toBe("");
  });
});

describe("XML", () => {
  it("bleibt bei Sonderzeichen und großen Inhalten heil", () => {
    const nasty = `</t:Subject><x a="1">&amp; ' \u0000\u0008ü`;
    expect(parseXml(`<a b="${escapeXml(nasty)}">${escapeXml(nasty)}</a>`).children[0]).toMatchObject({ text: `</t:Subject><x a="1">&amp; ' ü`, attributes: { b: `</t:Subject><x a="1">&amp; ' ü` } });
    const big = "A".repeat(34 * 1024 * 1024);
    expect(parseXml(`<a><b>${big}</b></a>`).children[0]!.children[0]!.text.length).toBe(big.length);
  });
});

describe("Quelle „Exchange“", () => {
  let sourceId = "";
  let client: Client;
  const body = () => ({ name: "Exchange", server: exchange.url, user: EX_USER, password: EX_PASSWORD, testMailbox: "ben@firma.test" });
  const setup = (change: object) => api("anna", "POST", "/api/admin/sources/exchange", { ...body(), ...change });
  const objects = async () => {
    const rows = await sql<{ id: string; name: string; kind: string; external_id: string; parent_id: string | null; classification: string; owner_user_id: string | null; missing_since: Date | null }[]>`
      select * from source_objects where source_id = ${sourceId}`;
    return Object.fromEntries(rows.map((row) => [row.name, row]));
  };
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const INBOX = "ben@firma.test/Posteingang";

  it("lehnt falsches Passwort, fremdes http, unbekannte und nicht freigegebene Postfächer ab", async () => {
    const wrong = await setup({ password: "falsch" });
    expect(wrong.status).toBe(400);
    expect(wrong.json.message).toContain("lehnt das Dienstkonto ab");
    expect((await setup({ server: "http://mail.firma.de" })).json.message).toContain("Ohne https");
    expect((await setup({ server: "ftp://mail.firma.de" })).status).toBe(400);
    expect((await setup({ testMailbox: "niemand@firma.test" })).json.message).toContain("kennt kein Postfach");
    expect((await setup({ testMailbox: "mia@firma.test" })).json.message).toContain("nicht erreichen");
    exchange.mode = "redirect";
    expect((await setup({})).json.message).toContain("leitet weiter");
    exchange.mode = "ok";
    expect((await api("ben", "POST", "/api/admin/sources/exchange", body())).status).toBe(403);
    expect(await sql`select 1 from sources`).toHaveLength(0);
  });

  it("richtet ein, ordnet nur erreichbare Postfächer zu und zeigt nur Mail-Ordner als Baum, alles ⬜", async () => {
    const created = await setup({});
    expect(created.status).toBe(200);
    sourceId = created.json.source.id;
    expect(created.json.result).toMatchObject({ status: "done", linked: 1 });
    expect(JSON.stringify(created.json)).not.toContain(EX_PASSWORD);
    const all = await objects();
    expect(Object.keys(all).filter((name) => !name.includes("/A-B")).sort()).toEqual([
      "ben@firma.test",
      "ben@firma.test/Entwürfe",
      INBOX,
      `${INBOX}/Kunden`,
      "ben@firma.test/Privat",
      "ben@firma.test/Papierkorb",
      "ben@firma.test/Kalender",
      "ben@firma.test/Kalender/Team",
    ].sort());
    // Kalender hängen nicht am Postfach, sie erben also weder Stufe noch Rechte.
    for (const name of ["ben@firma.test/Kalender", "ben@firma.test/Kalender/Team"]) expect(all[name]).toMatchObject({ kind: "calendar", parent_id: null, owner_user_id: people.ben!.id });
    expect(Object.keys(all).filter((name) => name.includes("/A-B"))).toHaveLength(2);
    expect(new Set(Object.values(all).map((row) => row.classification))).toEqual(new Set(["unclassified"]));
    expect(all["ben@firma.test"]).toMatchObject({ kind: "mailbox", owner_user_id: people.ben!.id, parent_id: null });
    expect(all[`${INBOX}/Kunden`]!.parent_id).toBe(all[INBOX]!.id);

    const city = await api("anna", "GET", "/api/city");
    const source = city.json.sources.find((entry: { id: string }) => entry.id === sourceId);
    expect(source).toMatchObject({ kind: "exchange", mode: "master", maxAccessLevel: "read", accessLevel: "read" });
    expect(source.connection).toContain("Exchange · 127.0.0.1");
    expect((await api("ben", "GET", "/api/my/accounts")).json.accounts).toEqual([expect.objectContaining({ sourceName: "Exchange", mode: "master", login: "ben@firma.test" })]);
  });

  it("lässt Schreiben nicht zu und legt gemeinsame Postfächer nur an, wenn Exchange sie kennt", async () => {
    expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access-level`, { accessLevel: "draft" })).status).toBeGreaterThanOrEqual(400);
    const [row] = await sql<{ access_level: string }[]>`select access_level from sources where id = ${sourceId}`;
    expect(row!.access_level).toBe("read");
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/accounts/shared`, { login: "gibtsnicht@firma.test" })).status).toBe(400);
    expect((await api("anna", "POST", `/api/admin/sources/${sourceId}/accounts/shared`, { login: "info@firma.test" })).status).toBe(200);
    expect(await objects()).toHaveProperty(["info@firma.test/Posteingang"]);
  });

  it("bietet einem MCP nur lesende Werkzeuge", async () => {
    const all = await objects();
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [all["ben@firma.test"]!.id], classification: "personal" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [all["ben@firma.test/Privat"]!.id], classification: "blocked" });
    expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: all["ben@firma.test"]!.id, level: "read" })).status).toBe(200);
    const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude von Ben", template: "read_draft" });
    ({ client } = await connectMcp(new URL(`${base}/mcp/${mcp.json.mcp.id}`), async (requestId) => (await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true })).json.redirectTo as string));
    expect((await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("exchange_")).sort()).toEqual([
      "exchange_list_folders",
      "exchange_read_attachment",
      "exchange_read_mail",
      "exchange_search_mails",
    ]);
    const folders = text(await call("exchange_list_folders", {}));
    expect(folders).toContain(INBOX);
    expect(folders).not.toContain("Privat");
    expect(folders).not.toContain("info@firma.test");
  });

  it("sucht und liest Mails und Anhänge", async () => {
    const newest = text(await call("exchange_search_mails", { folder: INBOX }));
    expect(newest.indexOf("Preisliste")).toBeLessThan(newest.indexOf("Angebotsentwurf"));
    const hits = async (args: object) => {
      const result = text(await call("exchange_search_mails", { folder: INBOX, ...args }));
      return [offer, prices].filter((mail) => result.includes(mail.id)).map((mail) => mail.subject);
    };
    expect(await hits({ subject: "Angebot" })).toEqual([offer.subject]);
    expect(await hits({ from: "eva@kunde.test" })).toEqual([prices.subject]);
    expect(await hits({ unread: true })).toEqual([offer.subject]);
    expect(await hits({ flagged: true, since: "2026-10-22", before: "2026-10-23" })).toEqual([prices.subject]);
    // Text und feste Bedingungen zusammen nimmt Exchange nicht an, das gleicht data-town aus.
    expect(await hits({ text: "preise", before: "2026-10-21" })).toEqual([offer.subject]);
    expect(await hits({ text: "preise", unread: true })).toEqual([offer.subject]);

    const read = text(await call("exchange_read_mail", { folder: INBOX, mail: offer.id }));
    expect(read).toContain("wir brauchen ein <Angebot>.");
    expect(read).toContain("Max Muster <max@kunde.test>");
    expect(text(await call("exchange_read_attachment", { folder: INBOX, mail: prices.id, attachment: 1 }))).toContain("Beratung;120");
    expect(text(await call("exchange_read_attachment", { folder: INBOX, mail: prices.id, attachment: 2 }))).toContain("nicht als Text");
    expect((await call("exchange_read_attachment", { folder: INBOX, mail: prices.id, attachment: 3 })).isError).toBe(true);
  });

  it("gibt über die Kennung keine Mail aus einem gesperrten Ordner heraus und holt sie gar nicht erst", async () => {
    exchange.calls.length = 0;
    for (const tool of ["exchange_read_mail", "exchange_read_attachment"]) {
      const result = await call(tool, { folder: INBOX, mail: secret.id, ...(tool.endsWith("attachment") ? { attachment: 1 } : {}) });
      expect(result.isError).toBe(true);
      expect(text(result)).not.toContain("Vertraulich");
      expect(text(result)).not.toContain("Befund");
    }
    expect(exchange.calls.length).toBeGreaterThan(0);
    expect(exchange.calls.filter((entry) => entry.body.includes("item:Body"))).toEqual([]);
    for (const folder of ["ben@firma.test/Privat", "info@firma.test/Posteingang"]) {
      expect((await call("exchange_search_mails", { folder })).isError).toBe(true);
    }
    // Eine Kennung mit XML darin kommt nicht bis zum Server.
    const before = exchange.calls.length;
    expect((await call("exchange_read_mail", { folder: INBOX, mail: 'AAAAAAAAAAAAAAAAAAAA"/><t:ItemId Id="x' })).isError).toBe(true);
    expect(exchange.calls.length).toBe(before);
  });

  it("gibt gelöschte Termine im Papierkorb nicht als Mail heraus", async () => {
    const TRASH = "ben@firma.test/Papierkorb";
    const list = text(await call("exchange_search_mails", { folder: TRASH }));
    expect(list).toContain("Alte Mail");
    expect(list).not.toContain("Therapie");
    const read = await call("exchange_read_mail", { folder: TRASH, mail: deleted.id });
    expect(read.isError).toBe(true);
    expect(text(read)).not.toContain("Therapie");
  });

  const CALENDAR = "ben@firma.test/Kalender";
  const JANUARY = { from: "2027-01-12", to: "2027-01-31" };

  it("gibt mit dem Postfach keinen Kalender frei, erst nach eigener Einstufung und eigenem Recht", async () => {
    // Ohne freigegebenen Kalender gibt es die Werkzeuge für diesen MCP gar nicht.
    const calendarTools = async () => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => /calendar|event/.test(name)).sort();
    expect(await calendarTools()).toEqual([]);
    await expect(call("exchange_read_event", { calendar: CALENDAR, event: EVENTS.meeting.id })).rejects.toThrow("not found");
    const id = (await objects())[CALENDAR]!.id;
    const city = await api("anna", "GET", "/api/city");
    expect(city.json.sources[0].objects.find((entry: { id: string }) => entry.id === id)).toMatchObject({ suggestion: "personal", classification: "unclassified" });
    await api("anna", "POST", "/api/admin/objects/classify", { ids: [id], classification: "personal" });
    expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: id, level: "read" })).status).toBe(200);
    expect(await calendarTools()).toEqual(["exchange_list_calendars", "exchange_list_events", "exchange_read_event"]);
    const calendars = text(await call("exchange_list_calendars", {}));
    expect(calendars).toContain(CALENDAR);
    expect(calendars).not.toContain("Kalender/Team");
    // Mail- und Kalender-Werkzeuge greifen nicht ineinander.
    expect((await call("exchange_search_mails", { folder: CALENDAR })).isError).toBe(true);
    expect((await call("exchange_read_event", { calendar: INBOX, event: offer.id })).isError).toBe(true);
    expect((await call("exchange_read_event", { calendar: "ben@firma.test/Kalender/Team", event: EVENTS.meeting.id })).isError).toBe(true);
  });

  it("zeigt Termine: Serien einzeln, ganztägige am richtigen Tag, private nie, vertrauliche als Belegt", async () => {
    const list = text(await call("exchange_list_events", JANUARY));
    expect(list).toContain("Projekt Leuchtturm");
    expect(list).toContain("Di 2027-01-12 10:00 bis 11:00 (Europe/Berlin)");
    expect(list.match(/Mi 2027-01-13, ganztägig/g)).toHaveLength(2);
    expect(list.match(/Teil einer Serie/g)).toHaveLength(2);
    expect(list).toContain("Belegt");
    for (const word of ["Zahnarzt", "Scheidungsanwalt", "Beta", "Notar", "Teamtag", EVENTS.private.id, EVENTS.personal.id]) expect(list).not.toContain(word);
    // Der letzte Tag zählt mit, danach ist Schluss.
    const oneDay = text(await call("exchange_list_events", { from: "2027-01-14", to: "2027-01-14" }));
    expect(oneDay).toContain("Jour fixe");
    expect(oneDay).not.toContain("Messe");
    expect(oneDay).not.toContain("Feiertag");
    // Auch die Suche verrät nichts über vertrauliche Termine.
    expect(text(await call("exchange_list_events", { ...JANUARY, query: "raum" }))).toContain("Leuchtturm");
    expect(text(await call("exchange_list_events", { ...JANUARY, query: "übernahme" }))).not.toContain("Belegt");
  });

  it("liest einen Termin mit Teilnehmern, aber nie den Inhalt privater oder vertraulicher", async () => {
    const read = text(await call("exchange_read_event", { calendar: CALENDAR, event: EVENTS.meeting.id }));
    for (const part of ["Agenda: Budget", "Organisiert von: Ben Mitarbeiter", "Eva <eva@kunde.test> (zugesagt)", "Max <max@kunde.test> (offen)"]) expect(read).toContain(part);
    exchange.calls.length = 0;
    const team = (await objects())["ben@firma.test/Kalender/Team"]!;
    expect(team.classification).toBe("unclassified");
    for (const id of [EVENTS.private.id, EVENTS.personal.id, deleted.id, event("team", { subject: "", start: "", end: "" }).id, offer.id]) {
      expect((await call("exchange_read_event", { calendar: CALENDAR, event: id })).isError).toBe(true);
    }
    const confidential = text(await call("exchange_read_event", { calendar: CALENDAR, event: EVENTS.confidential.id }));
    expect(confidential).toContain("Belegt");
    for (const word of ["Beta", "Kaufpreis", "Notar"]) expect(confidential).not.toContain(word);
    expect(exchange.calls.length).toBeGreaterThan(0);
    // Der Inhalt hat den Exchange-Server nie verlassen.
    expect(exchange.calls.filter((entry) => entry.body.includes("item:Body") || entry.body.includes("item:Subject"))).toEqual([]);
    // Ein Termin lässt sich auch nicht als Mail lesen.
    expect((await call("exchange_read_mail", { folder: INBOX, mail: EVENTS.meeting.id })).isError).toBe(true);
  });

  it("schreibt weder Inhalte noch Suchbegriffe noch das Passwort ins Log und ändert in Exchange nichts", async () => {
    const log = JSON.stringify(await listAudit(sql, { limit: 200 }));
    expect(log).toContain("messages.read");
    expect(log).toContain(offer.id);
    for (const word of ["Angebotsentwurf", "Preisliste", "eva@kunde.test", "Befund", "Leuchtturm", "Zahnarzt", "übernahme", EX_PASSWORD]) expect(log).not.toContain(word);
    const reading = ["FindFolder", "FindItem", "GetAttachment", "GetFolder", "GetItem"];
    expect(exchange.calls.filter((entry) => !reading.includes(entry.operation))).toEqual([]);
    expect([offer.read, prices.read]).toEqual([false, true]);
  });

  it("behält Rechte, wenn ein Ordner umbenannt oder verschoben wird", async () => {
    const before = (await objects())["ben@firma.test/Privat"]!;
    const folder = exchange.mailboxes.get("ben@firma.test")!.folders.find((entry) => entry.name === "Privat")!;
    folder.name = "Persönlich";
    folder.parent = "AAFolderPosteingang=";
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect((await objects())[`${INBOX}/Persönlich`]).toMatchObject({ id: before.id, classification: "blocked" });
  });

  it("behält Bekanntes bei Überlast und versucht ein falsches Passwort nur einmal pro Abgleich", async () => {
    exchange.mode = "busy";
    const busy = await call("exchange_search_mails", { folder: INBOX });
    expect(text(busy)).toContain("überlastet");
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(Object.values(await objects()).filter((row) => row.missing_since)).toEqual([]);
    exchange.mode = "ok";

    exchange.password = "geändert";
    exchange.rejected = 0;
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    expect(exchange.rejected).toBe(1);
    expect(Object.values(await objects()).filter((row) => row.missing_since)).toEqual([]);
    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    expect(detail.json.source.healthStatus).toBe("red");
    exchange.password = EX_PASSWORD;
  });

  it("meldet ein entzogenes Postfach und nimmt es aus dem Zugriff", async () => {
    exchange.mailboxes.get("ben@firma.test")!.impersonate = false;
    await api("anna", "POST", `/api/admin/sources/${sourceId}/sync`);
    const all = await objects();
    expect(all["ben@firma.test"]!.missing_since).not.toBeNull();
    expect(all["info@firma.test"]!.missing_since).toBeNull();
    const detail = await api("anna", "GET", `/api/admin/sources/${sourceId}`);
    expect(detail.json.source.healthStatus).toBe("yellow");
    expect((await call("exchange_search_mails", { folder: INBOX })).isError).toBe(true);
  });
});
