import http from "node:http";
import type { AddressInfo } from "node:net";
import { all, child, escapeXml, parseXml, textOf } from "../src/connectors/xml.js";

/**
 * Nachgebauter Exchange-Server für Tests: EWS mit Basic und ApplicationImpersonation, nach der Dokumentation von
 * Microsoft. Kann genau so viel, wie data-town braucht: GetFolder, FindFolder, FindItem, GetItem, GetAttachment.
 * Wie das Original nennt FindItem nur den Namen des Absenders, lehnt Suchtext zusammen mit Bedingungen ab, gibt eine
 * Mail aus jedem Ordner des Postfachs heraus, und Kennungen unterscheiden sich teils nur in der Groß-/Kleinschreibung.
 */

export const EX_USER = "FIRMA\\svc-datatown";
export const EX_PASSWORD = "dienst-geheim";

export interface FakeExchangeMail {
  id: string;
  from: { name: string; address: string };
  to: string;
  subject: string;
  body: string;
  received: string;
  read: boolean;
  flagged: boolean;
  attachments: { id: string; name: string; type: string; content: Buffer }[];
}

export interface FakeExchangeEvent {
  id: string;
  subject: string;
  /** Zeitpunkte in UTC, auch bei ganztägigen Terminen, wie im Original. */
  start: string;
  end: string;
  allDay?: boolean;
  sensitivity?: string;
  type?: "Single" | "Occurrence" | "Exception";
  location?: string;
  body?: string;
  organizer?: string;
  attendees?: { name: string; address: string; response: string }[];
}

export interface FakeExchangeFolder {
  id: string;
  name: string;
  /** Kennung des Elternordners, "root" = oberste Ebene. */
  parent: string;
  cls: string;
  distinguished?: string;
  hidden?: boolean;
  mails: FakeExchangeMail[];
  /** Termine. In einem Mail-Ordner (Papierkorb) liegen sie zwischen den Mails. */
  events?: FakeExchangeEvent[];
}

export interface FakeExchange {
  url: string;
  mailboxes: Map<string, { impersonate: boolean; folders: FakeExchangeFolder[] }>;
  calls: { mailbox: string; operation: string; body: string }[];
  /** Angriffe auf das Dienstkonto: abgelehnte Anmeldungen. */
  rejected: number;
  password: string;
  mode: "ok" | "busy" | "redirect";
  close(): Promise<void>;
}

let counter = 0;
export function exMail(input: Partial<FakeExchangeMail> & { subject: string; body: string }): FakeExchangeMail {
  counter += 1;
  return {
    id: `AAMkADk5ITEM${String(counter).padStart(8, "0")}/+AAA=`,
    from: { name: "Max Muster", address: "max@kunde.test" },
    to: "ben@firma.test",
    received: `2026-10-${String((counter % 27) + 1).padStart(2, "0")}T08:30:00Z`,
    read: false,
    flagged: false,
    attachments: [],
    ...input,
  };
}

export function exFolder(id: string, name: string, options: Partial<FakeExchangeFolder> = {}): FakeExchangeFolder {
  return { id, name, parent: "root", cls: "IPF.Note", mails: [], ...options };
}

const NS = `xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"`;
const envelope = (body: string) => `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Header/><s:Body ${NS}>${body}</s:Body></s:Envelope>`;
const fault = (code: string) =>
  envelope(
    `<s:Fault><faultcode xmlns:a="http://schemas.microsoft.com/exchange/services/2006/types">a:${code}</faultcode><faultstring xml:lang="en-US">Fehler</faultstring><detail><e:ResponseCode xmlns:e="http://schemas.microsoft.com/exchange/services/2006/errors">${code}</e:ResponseCode><e:Message xmlns:e="http://schemas.microsoft.com/exchange/services/2006/errors">Fehler</e:Message></detail></s:Fault>`,
  );
const response = (operation: string, inner: string) =>
  envelope(`<m:${operation}Response><m:ResponseMessages><m:${operation}ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>${inner}</m:${operation}ResponseMessage></m:ResponseMessages></m:${operation}Response>`);
const failure = (operation: string, code: string) =>
  envelope(`<m:${operation}Response><m:ResponseMessages><m:${operation}ResponseMessage ResponseClass="Error"><m:MessageText>Fehler</m:MessageText><m:ResponseCode>${code}</m:ResponseCode></m:${operation}ResponseMessage></m:ResponseMessages></m:${operation}Response>`);

/** Die Suchsprache, soweit data-town sie benutzt: feld:(wort "feste folge") AND (…). */
function found(mail: FakeExchangeMail, query: string): boolean {
  return query.split(" AND ").every((part) => {
    const [, key, inner] = /^(?:(from|to|subject):)?\((.*)\)$/.exec(part) ?? [];
    if (inner === undefined) throw new Error(`Unbekannte Suche: ${part}`);
    const fields = { from: `${mail.from.name} ${mail.from.address}`, to: mail.to, subject: mail.subject };
    const text = (key ? fields[key as keyof typeof fields] : `${Object.values(fields).join(" ")} ${mail.body}`).toLowerCase();
    return [...inner.matchAll(/"([^"]*)"|(\S+)/g)].every(([, exact, word]) =>
      exact !== undefined ? text.includes(exact.toLowerCase()) : text.split(/[^\p{L}\p{N}]+/u).some((entry) => entry.startsWith(word!)),
    );
  });
}

export async function startFakeExchange(): Promise<FakeExchange> {
  const fake: FakeExchange = { url: "", mailboxes: new Map(), calls: [], rejected: 0, password: EX_PASSWORD, mode: "ok", close: async () => undefined };

  const handle = (raw: string): { status: number; body: string } => {
    const tree = child(parseXml(raw), "Envelope")!;
    const operationNode = child(tree, "Body")!.children[0]!;
    const operation = operationNode.local;
    const mailboxName = textOf(all(child(tree, "Header")!, "ConnectingSID")[0], "SmtpAddress").toLowerCase();
    fake.calls.push({ mailbox: mailboxName, operation, body: raw });
    const mailbox = fake.mailboxes.get(mailboxName);
    if (!mailbox) return { status: 500, body: fault("ErrorNonExistentMailbox") };
    if (!mailbox.impersonate) return { status: 500, body: fault("ErrorImpersonateUserDenied") };
    if (fake.mode === "busy") return { status: 500, body: fault("ErrorServerBusy") };
    const mailXml = (folder: FakeExchangeFolder, mail: FakeExchangeMail, full: boolean) => {
      const wanted = new Set([...all(operationNode, "FieldURI")].map((node) => node.attributes.FieldURI));
      const has = (uri: string, xml: string) => (wanted.has(uri) ? xml : "");
      const box = (name: string, address: string) => `<t:Mailbox><t:Name>${escapeXml(name)}</t:Name>${full ? `<t:EmailAddress>${escapeXml(address)}</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType>` : ""}</t:Mailbox>`;
      return `<t:Message><t:ItemId Id="${mail.id}" ChangeKey="CQAAABYAAAA"/>${has("item:ParentFolderId", `<t:ParentFolderId Id="${folder.id}" ChangeKey="AQAAAA=="/>`)}${has("item:Subject", `<t:Subject>${escapeXml(mail.subject)}</t:Subject>`)}${full ? has("item:Body", `<t:Body BodyType="Text">${escapeXml(mail.body)}</t:Body>`) : ""}${full && mail.attachments.length ? has("item:Attachments", `<t:Attachments>${mail.attachments.map((entry) => `<t:FileAttachment><t:AttachmentId Id="${entry.id}"/><t:Name>${escapeXml(entry.name)}</t:Name><t:ContentType>${entry.type}</t:ContentType><t:Size>${entry.content.length}</t:Size><t:IsInline>false</t:IsInline></t:FileAttachment>`).join("")}</t:Attachments>`) : ""}${has("item:DateTimeReceived", `<t:DateTimeReceived>${mail.received}</t:DateTimeReceived>`)}${has("item:Size", `<t:Size>${mail.body.length + 2000}</t:Size>`)}${has("item:DisplayTo", `<t:DisplayTo>${escapeXml(mail.to)}</t:DisplayTo>`)}${has("item:HasAttachments", `<t:HasAttachments>${mail.attachments.length > 0}</t:HasAttachments>`)}${mail.flagged ? `<t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x1090" PropertyType="Integer"/><t:Value>2</t:Value></t:ExtendedProperty>` : ""}${full ? has("message:ToRecipients", `<t:ToRecipients>${box(mail.to, mail.to)}</t:ToRecipients>`) : ""}${has("message:From", `<t:From>${box(mail.from.name, mail.from.address)}</t:From>`)}${has("message:IsRead", `<t:IsRead>${mail.read}</t:IsRead>`)}</t:Message>`;
    };

    const eventXml = (folder: FakeExchangeFolder, event: FakeExchangeEvent, full: boolean) => {
      const wanted = new Set(all(operationNode, "FieldURI").map((node) => node.attributes.FieldURI));
      const has = (uri: string, xml: string) => (wanted.has(uri) ? xml : "");
      return `<t:CalendarItem><t:ItemId Id="${event.id}" ChangeKey="DwAAABYAAAA"/>${has("item:ParentFolderId", `<t:ParentFolderId Id="${folder.id}" ChangeKey="AQAAAA=="/>`)}${has("item:Subject", `<t:Subject>${escapeXml(event.subject)}</t:Subject>`)}${has("item:Sensitivity", `<t:Sensitivity>${event.sensitivity ?? "Normal"}</t:Sensitivity>`)}${full ? has("item:Body", `<t:Body BodyType="Text">${escapeXml(event.body ?? "")}</t:Body>`) : ""}${has("calendar:Start", `<t:Start>${event.start}</t:Start>`)}${has("calendar:End", `<t:End>${event.end}</t:End>`)}${has("calendar:IsAllDayEvent", `<t:IsAllDayEvent>${event.allDay ?? false}</t:IsAllDayEvent>`)}${has("calendar:Location", `<t:Location>${escapeXml(event.location ?? "")}</t:Location>`)}${has("calendar:IsCancelled", "<t:IsCancelled>false</t:IsCancelled>")}${has("calendar:CalendarItemType", `<t:CalendarItemType>${event.type ?? "Single"}</t:CalendarItemType>`)}${event.organizer ? has("calendar:Organizer", `<t:Organizer><t:Mailbox><t:Name>${escapeXml(event.organizer)}</t:Name></t:Mailbox></t:Organizer>`) : ""}${event.attendees ? has("calendar:RequiredAttendees", `<t:RequiredAttendees>${event.attendees.map((entry) => `<t:Attendee><t:Mailbox><t:Name>${escapeXml(entry.name)}</t:Name><t:EmailAddress>${entry.address}</t:EmailAddress></t:Mailbox><t:ResponseType>${entry.response}</t:ResponseType></t:Attendee>`).join("")}</t:RequiredAttendees>`) : ""}</t:CalendarItem>`;
    };

    if (operation === "GetFolder") {
      const name = all(operationNode, "DistinguishedFolderId")[0]?.attributes.Id;
      const folder = mailbox.folders.find((entry) => entry.distinguished === name);
      if (!folder) return { status: 200, body: failure(operation, "ErrorFolderNotFound") };
      return { status: 200, body: response(operation, `<m:Folders><t:Folder><t:FolderId Id="${folder.id}" ChangeKey="AQAAAA=="/></t:Folder></m:Folders>`) };
    }
    if (operation === "FindFolder") {
      const view = all(operationNode, "IndexedPageFolderView")[0]!.attributes;
      const from = Number(view.Offset);
      // Der nachgebaute Server liefert höchstens drei Ordner auf einmal, damit das Blättern geprüft ist.
      const page = mailbox.folders.slice(from, from + 3);
      const last = from + page.length >= mailbox.folders.length;
      const xml = page
        .map((folder) => {
          const tag = folder.cls === "IPF.Appointment" ? "CalendarFolder" : folder.cls === "IPF.Contact" ? "ContactsFolder" : "Folder";
          return `<t:${tag}><t:FolderId Id="${folder.id}" ChangeKey="AQAAAA=="/><t:ParentFolderId Id="${folder.parent}" ChangeKey="AQAAAA=="/><t:FolderClass>${folder.cls}</t:FolderClass><t:DisplayName>${escapeXml(folder.name)}</t:DisplayName>${folder.hidden ? `<t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x10f4" PropertyType="Boolean"/><t:Value>true</t:Value></t:ExtendedProperty>` : ""}</t:${tag}>`;
        })
        .join("");
      return { status: 200, body: response(operation, `<m:RootFolder IndexedPagingOffset="${from + page.length}" TotalItemsInView="${mailbox.folders.length}" IncludesLastItemInRange="${last}"><t:Folders>${xml}</t:Folders></m:RootFolder>`) };
    }
    if (operation === "FindItem") {
      const folder = mailbox.folders.find((entry) => entry.id === all(operationNode, "FolderId")[0]?.attributes.Id);
      if (!folder) return { status: 200, body: failure(operation, "ErrorItemNotFound") };
      const range = child(operationNode, "CalendarView")?.attributes;
      if (range) {
        if (child(operationNode, "Restriction") || child(operationNode, "SortOrder") || child(operationNode, "QueryString")) return { status: 200, body: failure(operation, "ErrorInvalidOperation") };
        const events = (folder.events ?? []).filter((event) => Date.parse(event.end) >= Date.parse(range.StartDate!) && Date.parse(event.start) < Date.parse(range.EndDate!));
        const page = events.slice(0, Number(range.MaxEntriesReturned));
        return { status: 200, body: response(operation, `<m:RootFolder TotalItemsInView="${events.length}" IncludesLastItemInRange="${page.length === events.length}"><t:Items>${page.map((event) => eventXml(folder, event, false)).join("")}</t:Items></m:RootFolder>`) };
      }
      const query = textOf(operationNode, "QueryString");
      const restriction = child(operationNode, "Restriction");
      if (query && restriction) return { status: 200, body: failure(operation, "ErrorInvalidOperation") };
      let hits = folder.mails.filter((mail) => !query || found(mail, query));
      const conditions = restriction ? (child(restriction, "And")?.children ?? restriction.children) : [];
      for (const condition of conditions) {
        const value = all(condition, "Constant")[0]!.attributes.Value!;
        const uri = child(condition, "FieldURI")?.attributes.FieldURI ?? child(condition, "ExtendedFieldURI")?.attributes.PropertyTag;
        hits = hits.filter((mail) => {
          if (uri === "message:IsRead") return String(mail.read) === value;
          if (uri === "0x1090") return mail.flagged;
          const at = Date.parse(mail.received);
          return condition.local === "IsLessThan" ? at < Date.parse(value) : at >= Date.parse(value);
        });
      }
      hits = [...hits].sort((a, b) => b.received.localeCompare(a.received));
      const view = child(operationNode, "IndexedPageItemView")!.attributes;
      const page = hits.slice(Number(view.Offset), Number(view.Offset) + Number(view.MaxEntriesReturned));
      const last = Number(view.Offset) + page.length >= hits.length;
      return { status: 200, body: response(operation, `<m:RootFolder IndexedPagingOffset="${page.length}" TotalItemsInView="${hits.length}" IncludesLastItemInRange="${last}"><t:Items>${(folder.events ?? []).map((event) => eventXml(folder, event, false)).join("")}${page.map((mail) => mailXml(folder, mail, false)).join("")}</t:Items></m:RootFolder>`) };
    }
    if (operation === "GetItem") {
      const id = all(operationNode, "ItemId")[0]?.attributes.Id;
      for (const folder of mailbox.folders) {
        const mail = folder.mails.find((entry) => entry.id === id);
        if (mail) return { status: 200, body: response(operation, `<m:Items>${mailXml(folder, mail, true)}</m:Items>`) };
        const event = folder.events?.find((entry) => entry.id === id);
        if (event) return { status: 200, body: response(operation, `<m:Items>${eventXml(folder, event, true)}</m:Items>`) };
      }
      return { status: 200, body: failure(operation, "ErrorItemNotFound") };
    }
    if (operation === "GetAttachment") {
      const id = all(operationNode, "AttachmentId")[0]?.attributes.Id;
      const entry = mailbox.folders.flatMap((folder) => folder.mails).flatMap((mail) => mail.attachments).find((candidate) => candidate.id === id);
      if (!entry) return { status: 200, body: failure(operation, "ErrorItemNotFound") };
      return { status: 200, body: response(operation, `<m:Attachments><t:FileAttachment><t:AttachmentId Id="${entry.id}"/><t:Name>${escapeXml(entry.name)}</t:Name><t:Content>${entry.content.toString("base64")}</t:Content></t:FileAttachment></m:Attachments>`) };
    }
    throw new Error(`Nicht vorgesehen: ${operation}`);
  };

  const server = http.createServer((request, reply) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (fake.mode === "redirect") return void reply.writeHead(302, { location: "/owa/auth/logon.aspx" }).end();
      if (request.url !== "/EWS/Exchange.asmx" || request.method !== "POST") return void reply.writeHead(404).end();
      if (request.headers.authorization !== `Basic ${Buffer.from(`${EX_USER}:${fake.password}`).toString("base64")}`) {
        fake.rejected += 1;
        return void reply.writeHead(401, { "www-authenticate": 'Basic realm="exchange"' }).end();
      }
      const result = handle(Buffer.concat(chunks).toString("utf8"));
      reply.writeHead(result.status, { "content-type": "text/xml; charset=utf-8" }).end(result.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise((resolve) => server.close(() => resolve()));
  return fake;
}
