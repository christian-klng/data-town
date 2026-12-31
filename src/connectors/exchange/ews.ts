import { BLOCKED_MESSAGE, isBlockedError } from "../../safety/outbound.js";
import { AccessError, UserFacingError, type ConnectorContext } from "../types.js";
import { localDate, shiftDate, type CalendarEvent } from "../nextcloud/ical.js";
import { all, child, escapeXml, parseXml, textOf, type XmlNode } from "../xml.js";

/**
 * EWS (Exchange Web Services) auf einem eigenen Exchange-Server ab 2013 SP1. Zugangsmuster A (KONZEPT.md, Abschnitt 8,
 * „Exchange (eigener Server)“): ein Dienstkonto mit Basic über HTTPS, das im Namen eines Postfachs handelt
 * (ApplicationImpersonation). Welche Postfächer es erreicht, begrenzt der Exchange-Admin.
 * Mails und Termine. Nur lesende Aufrufe: GetFolder, FindFolder, FindItem, GetItem, GetAttachment.
 */

/** Nicht geheime Einstellungen der Quelle (sources.config). */
export interface ExchangeConfig {
  /** Adresse von EWS, z.B. https://mail.firma.de/EWS/Exchange.asmx */
  url: string;
  host: string;
  /** Dienstkonto, z.B. FIRMA\svc-datatown oder svc-datatown@firma.de */
  user: string;
  /** Wie bei Mail mit Master-User: Postfächer kommen aus der Kontozuordnung, ohne eigenes Passwort. */
  mode: "master";
}

export interface ExchangeCredentials {
  password: string;
}

export function exchangeConfig(ctx: Pick<ConnectorContext, "source">): ExchangeConfig {
  return ctx.source.config as unknown as ExchangeConfig;
}

/** Eine Seite Text oder Treffer ist viel kleiner; Anhänge kommen als Base64. */
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const PAGE = 500;

/** Fehler zu genau einem Postfach oder Element, mit dem Code von Exchange. */
export class EwsError extends Error {
  constructor(readonly code: string) {
    super(`Exchange meldet ${code}.`);
  }
}

/** Das Postfach gibt es nicht, oder das Dienstkonto darf es nicht erreichen. Andere Postfächer betrifft das nicht. */
const MAILBOX_DENIED = new Set([
  "ErrorImpersonateUserDenied",
  "ErrorImpersonationDenied",
  "ErrorImpersonationFailed",
  "ErrorNonExistentMailbox",
  "ErrorNonPrimarySmtpAddress",
  "ErrorInvalidSmtpAddress",
  "ErrorMissingEmailAddress",
  "ErrorUserNotFound",
]);

export function isMailboxDenied(error: unknown): boolean {
  return error instanceof EwsError && MAILBOX_DENIED.has(error.code);
}

function connectionMessage(error: unknown): string {
  const cause = (error as { cause?: { code?: string } } | null)?.cause?.code ?? (error as { name?: string } | null)?.name ?? "";
  if (cause === "TimeoutError") return "Zeitüberschreitung";
  if (/CERT|SELF_SIGNED|UNABLE_TO/.test(cause)) return `Zertifikat nicht vertrauenswürdig (${cause})`;
  return cause || "unbekannter Fehler";
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error("Die Antwort von Exchange ist zu groß.");
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Ein Aufruf im Namen von `mailbox`. Liefert die ResponseMessage, wirft EwsError bei einem Fehler von Exchange. */
async function call(ctx: ConnectorContext, mailbox: string, operation: string, options: { culture?: string } = {}): Promise<XmlNode> {
  const config = exchangeConfig(ctx);
  const { password } = await ctx.credentials.get<ExchangeCredentials>();
  const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages">
<soap:Header><t:RequestServerVersion Version="Exchange2013_SP1"/>${options.culture ? `<t:MailboxCulture>${options.culture}</t:MailboxCulture>` : ""}<t:ExchangeImpersonation><t:ConnectingSID><t:SmtpAddress>${escapeXml(mailbox)}</t:SmtpAddress></t:ConnectingSID></t:ExchangeImpersonation></soap:Header>
<soap:Body>${operation}</soap:Body></soap:Envelope>`;
  let response: Response;
  let text: string;
  try {
    response = await ctx.fetch(config.url, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${config.user}:${password}`, "utf8").toString("base64")}`,
        "content-type": "text/xml; charset=utf-8",
        accept: "text/xml",
        "user-agent": "data-town",
        "x-anchormailbox": mailbox.replace(/[^\x21-\x7e]/g, ""),
      },
      body: envelope,
      // Nie einer Weiterleitung folgen: Sie führt meist zu einer Anmeldeseite, und das Passwort gehört nur an EWS.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await readLimited(response);
  } catch (error) {
    if (isBlockedError(error)) throw new Error(BLOCKED_MESSAGE);
    throw new Error(`Der Exchange-Server ist nicht erreichbar (${connectionMessage(error)}).`);
  }
  if (response.status === 401) throw new AccessError("Exchange lehnt das Dienstkonto ab. Bitte Name und Passwort prüfen und ob Basic für EWS erlaubt ist.");
  if (response.status === 403) throw new AccessError("Exchange verweigert dem Dienstkonto den Zugriff auf EWS (HTTP 403).");
  if (response.status >= 300 && response.status < 400) throw new Error(`Der Server leitet weiter statt zu antworten (HTTP ${response.status}). Vermutlich steht eine Anmeldeseite vor EWS.`);
  if (response.status === 503) throw new UserFacingError("Exchange ist gerade überlastet. Bitte gleich noch einmal versuchen.");

  const body = child(child(parseXml(text), "Envelope"), "Body");
  if (!body) throw new Error(`Der Server antwortet nicht wie EWS (HTTP ${response.status}).`);
  const fault = child(body, "Fault");
  if (fault) return fail(all(fault, "ResponseCode")[0]?.text.trim() ?? "");
  const message = all(body, "ResponseMessages")[0]?.children[0];
  if (!message) throw new Error("Exchange antwortet ohne Ergebnis.");
  if (message.attributes.ResponseClass === "Error") return fail(textOf(message, "ResponseCode"));
  return message;
}

function fail(raw: string): never {
  const code = /^[A-Za-z0-9.:]{1,100}$/.test(raw) ? raw.slice(raw.lastIndexOf(":") + 1) : "einen unbekannten Fehler";
  if (code === "ErrorServerBusy" || code === "ErrorTimeoutExpired" || code === "ErrorMailboxStoreUnavailable" || code === "ErrorMailboxMoveInProgress") {
    throw new UserFacingError("Exchange ist gerade überlastet oder das Postfach kurz nicht verfügbar. Bitte gleich noch einmal versuchen.");
  }
  throw new EwsError(code);
}

// ---- Ordner -----------------------------------------------------------------------------------------------------------

export const SPECIAL_FOLDERS = { inbox: "Posteingang", drafts: "Entwürfe", sentitems: "Gesendet", deleteditems: "Papierkorb", junkemail: "Spam" } as const;
export type SpecialFolder = keyof typeof SPECIAL_FOLDERS;

export interface EwsFolder {
  id: string;
  parentId: string;
  name: string;
  /** Kontakte, Aufgaben und Verstecktes (null) übernimmt data-town nicht, auch nicht den Geburtstagskalender. */
  content: "mail" | "calendar" | null;
  special: SpecialFolder | null;
}

/** Erreicht das Dienstkonto dieses Postfach? Wirft AccessError oder EwsError. */
export async function checkMailbox(ctx: ConnectorContext, mailbox: string): Promise<void> {
  await call(
    ctx,
    mailbox,
    `<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape></m:FolderShape><m:FolderIds><t:DistinguishedFolderId Id="inbox"/></m:FolderIds></m:GetFolder>`,
  );
}

async function specialFolders(ctx: ConnectorContext, mailbox: string): Promise<Map<string, SpecialFolder>> {
  const result = new Map<string, SpecialFolder>();
  for (const name of Object.keys(SPECIAL_FOLDERS) as SpecialFolder[]) {
    try {
      const message = await call(
        ctx,
        mailbox,
        `<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape></m:FolderShape><m:FolderIds><t:DistinguishedFolderId Id="${name}"/></m:FolderIds></m:GetFolder>`,
      );
      const id = all(message, "FolderId")[0]?.attributes.Id;
      if (id) result.set(id, name);
    } catch (error) {
      // Fehlt ein besonderer Ordner, z.B. Spam, ist das kein Fehler des Postfachs.
      if (!(error instanceof EwsError) || isMailboxDenied(error)) throw error;
    }
  }
  return result;
}

/** Alle Ordner des Postfachs unter der obersten Ebene, die Outlook zeigt. */
export async function listFolders(ctx: ConnectorContext, mailbox: string): Promise<EwsFolder[]> {
  const special = await specialFolders(ctx, mailbox);
  const folders: EwsFolder[] = [];
  for (let offset = 0; offset < PAGE * 20; ) {
    const message = await call(
      ctx,
      mailbox,
      `<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties><t:FieldURI FieldURI="folder:DisplayName"/><t:FieldURI FieldURI="folder:ParentFolderId"/><t:FieldURI FieldURI="folder:FolderClass"/><t:ExtendedFieldURI PropertyTag="0x10F4" PropertyType="Boolean"/></t:AdditionalProperties></m:FolderShape><m:IndexedPageFolderView MaxEntriesReturned="${PAGE}" Offset="${offset}" BasePoint="Beginning"/><m:ParentFolderIds><t:DistinguishedFolderId Id="msgfolderroot"/></m:ParentFolderIds></m:FindFolder>`,
    );
    const root = child(message, "RootFolder");
    const page = child(root, "Folders")?.children ?? [];
    for (const node of page) {
      const id = child(node, "FolderId")?.attributes.Id;
      if (!id) continue;
      const kind = textOf(node, "FolderClass");
      const hidden = textOf(child(node, "ExtendedProperty"), "Value") === "true";
      folders.push({
        id,
        parentId: child(node, "ParentFolderId")?.attributes.Id ?? "",
        name: textOf(node, "DisplayName"),
        content: hidden
          ? null
          : node.local === "Folder" && (kind === "" || /^IPF\.Note(\.|$)/i.test(kind))
            ? "mail"
            : node.local === "CalendarFolder" && /^IPF\.Appointment$/i.test(kind)
              ? "calendar"
              : null,
        special: special.get(id) ?? null,
      });
    }
    if (root?.attributes.IncludesLastItemInRange !== "false" || page.length === 0) break;
    offset += page.length;
  }
  return folders;
}

/** Metadaten eines Ordners oder Kalenders in der Datenbank. */
export interface FolderMeta {
  login: string;
  folderId: string;
  special: SpecialFolder | null;
  [key: string]: unknown;
}

/** Fehler zu einem einzelnen Postfach sind kein Fehler der Quelle. */
export async function inMailbox<T>(ctx: ConnectorContext, login: string, run: () => Promise<T>): Promise<T> {
  // Zwischen zwei Synchronisierungen entfernte Zuordnungen gelten sofort.
  if (!(await ctx.accounts.list()).some((account) => account.login.toLowerCase() === login.toLowerCase())) {
    throw new UserFacingError(`Das Postfach ${login} ist nicht mehr zugeordnet.`);
  }
  try {
    return await run();
  } catch (error) {
    if (isMailboxDenied(error)) throw new UserFacingError(`Das Dienstkonto erreicht das Postfach ${login} nicht mehr. Bitte an einen Admin wenden.`);
    throw error;
  }
}

// ---- Mails --------------------------------------------------------------------------------------------------------------

/** Was data-town als Mail liefert. Ein Mail-Ordner wie der Papierkorb enthält auch Termine, Kontakte und Aufgaben. */
const MAIL_ITEMS = new Set(["Message", "MeetingMessage", "MeetingRequest", "MeetingResponse", "MeetingCancellation", "PostItem"]);

export interface EwsMail {
  id: string;
  folderId: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  replyTo: string;
  received: string | null;
  read: boolean;
  flagged: boolean;
  size: number;
  hasAttachments: boolean;
  body: string;
  attachments: { id: string; name: string; type: string; size: number; file: boolean }[];
}

const field = (uri: string) => `<t:FieldURI FieldURI="${uri}"/>`;
/** Fahne (PR_FLAG_STATUS, 2 = zur Nachverfolgung). */
const FLAG = `<t:ExtendedFieldURI PropertyTag="0x1090" PropertyType="Integer"/>`;

function person(node: XmlNode | undefined): string {
  const name = textOf(node, "Name");
  const address = textOf(node, "EmailAddress");
  // Interne Absender nennt Exchange manchmal mit einer X.500-Adresse, die niemandem hilft.
  const mail = address.includes("@") ? address : "";
  return mail && name && name !== mail ? `${name} <${mail}>` : mail || name;
}

const people = (node: XmlNode | undefined) => (node?.children ?? []).filter((entry) => entry.local === "Mailbox").map(person).filter(Boolean).join(", ");

function toMail(node: XmlNode): EwsMail {
  return {
    id: child(node, "ItemId")?.attributes.Id ?? "",
    folderId: child(node, "ParentFolderId")?.attributes.Id ?? "",
    subject: textOf(node, "Subject"),
    from: person(child(child(node, "From"), "Mailbox")),
    to: people(child(node, "ToRecipients")) || textOf(node, "DisplayTo"),
    cc: people(child(node, "CcRecipients")) || textOf(node, "DisplayCc"),
    replyTo: people(child(node, "ReplyTo")),
    received: textOf(node, "DateTimeReceived") || null,
    read: textOf(node, "IsRead") !== "false",
    flagged: textOf(child(node, "ExtendedProperty"), "Value") === "2",
    size: Number(textOf(node, "Size")) || 0,
    hasAttachments: textOf(node, "HasAttachments") === "true",
    body: child(node, "Body")?.text ?? "",
    attachments: (child(node, "Attachments")?.children ?? []).map((entry) => ({
      id: child(entry, "AttachmentId")?.attributes.Id ?? "",
      name: textOf(entry, "Name") || "(ohne Namen)",
      type: textOf(entry, "ContentType") || "application/octet-stream",
      size: Number(textOf(entry, "Size")) || 0,
      file: entry.local === "FileAttachment",
    })),
  };
}

export interface MailQuery {
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: Date;
  before?: Date;
  unread?: boolean;
  flagged?: boolean;
}

/** Höchstens so viele Treffer der Volltextsuche sieht data-town durch. */
const MAX_SCAN = 1000;

/**
 * Suchbegriffe für die Suche von Exchange (AQS): immer als Text, nie als Teil der Suchsprache. Einfache Wörter stehen
 * ohne Anführungszeichen, dann findet „Angebot“ auch „Angebotsentwurf“, und klein, weil nur AND, OR und NOT in
 * Großbuchstaben Befehle sind. Alles mit Sonderzeichen, z.B. eine Adresse, sucht Exchange als feste Zeichenfolge.
 */
function words(value: string | undefined): string {
  const terms = (value ?? "")
    .replace(/"/g, " ")
    .split(/\s+/)
    .filter((term) => /[\p{L}\p{N}]/u.test(term))
    .map((term) => (/^[\p{L}\p{N}]+$/u.test(term) ? term.toLowerCase() : `"${term}"`));
  return terms.length ? `(${terms.join(" ")})` : "";
}

/** Suchtext aus den Textfeldern, leer ohne Textfelder. */
export function queryString(query: MailQuery): string {
  const parts: string[] = [];
  for (const key of ["from", "to", "subject"] as const) if (words(query[key])) parts.push(`${key}:${words(query[key])}`);
  if (words(query.text)) parts.push(words(query.text));
  return parts.join(" AND ");
}

function restriction(query: MailQuery): string {
  const compare = (kind: string, uri: string, value: string) => `<t:${kind}>${uri}<t:FieldURIOrConstant><t:Constant Value="${value}"/></t:FieldURIOrConstant></t:${kind}>`;
  const received = field("item:DateTimeReceived");
  const parts = [
    ...(query.since ? [compare("IsGreaterThanOrEqualTo", received, query.since.toISOString())] : []),
    ...(query.before ? [compare("IsLessThan", received, query.before.toISOString())] : []),
    ...(query.unread ? [compare("IsEqualTo", field("message:IsRead"), "false")] : []),
    ...(query.flagged ? [compare("IsEqualTo", FLAG, "2")] : []),
  ];
  if (!parts.length) return "";
  return `<m:Restriction>${parts.length > 1 ? `<t:And>${parts.join("")}</t:And>` : parts[0]}</m:Restriction>`;
}

const matches = (query: MailQuery, mail: EwsMail) => {
  const at = mail.received ? Date.parse(mail.received) : NaN;
  if (query.since && !(at >= query.since.getTime())) return false;
  if (query.before && !(at < query.before.getTime())) return false;
  return !(query.unread && mail.read) && !(query.flagged && !mail.flagged);
};

/**
 * Mails eines Ordners, neueste zuerst. Exchange nimmt entweder eine Volltextsuche oder feste Bedingungen an, nicht
 * beides: Mit Textfeldern sucht Exchange im Text, Datum, ungelesen und Fahne prüft dann data-town.
 */
export async function findMails(ctx: ConnectorContext, mailbox: string, folderId: string, query: MailQuery, limit: number): Promise<{ mails: EwsMail[]; total: number }> {
  const search = queryString(query);
  if (!search && (query.from || query.to || query.subject || query.text)) throw new UserFacingError("Bitte mit mindestens einem Wort suchen.");
  const localFilter = search !== "" && Boolean(query.since || query.before || query.unread || query.flagged);
  const size = search ? 200 : limit;
  const mails: EwsMail[] = [];
  let total = 0;
  let complete = false;
  for (let offset = 0; offset < MAX_SCAN; ) {
    const message = await call(
      ctx,
      mailbox,
      `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>${["item:Subject", "item:DateTimeReceived", "item:Size", "item:DisplayTo", "item:DisplayCc", "item:HasAttachments", "item:ParentFolderId", "message:From", "message:IsRead"].map(field).join("")}${FLAG}</t:AdditionalProperties></m:ItemShape><m:IndexedPageItemView MaxEntriesReturned="${size}" Offset="${offset}" BasePoint="Beginning"/>${search ? "" : restriction(query)}<m:SortOrder><t:FieldOrder Order="Descending">${field("item:DateTimeReceived")}</t:FieldOrder></m:SortOrder><m:ParentFolderIds><t:FolderId Id="${escapeXml(folderId)}"/></m:ParentFolderIds>${search ? `<m:QueryString>${escapeXml(search)}</m:QueryString>` : ""}</m:FindItem>`,
      // Die Suchwörter from:, subject: … sind englisch, auch wenn das Postfach deutsch ist.
      search ? { culture: "en-US" } : {},
    );
    const root = child(message, "RootFolder");
    const page = child(root, "Items")?.children ?? [];
    if (offset === 0) total = Number(root?.attributes.TotalItemsInView) || page.length;
    mails.push(...page.filter((node) => MAIL_ITEMS.has(node.local)).map(toMail).filter((mail) => mail.id));
    offset += page.length;
    // Ohne Textsuche ist die Reihenfolge verlässlich, dann genügt eine volle Trefferliste.
    complete = (!search && mails.length >= limit) || root?.attributes.IncludesLastItemInRange !== "false" || page.length === 0;
    if (complete) break;
  }
  const hits = localFilter ? mails.filter((mail) => matches(query, mail)) : mails;
  if (search && !complete && hits.length < limit) throw new UserFacingError(`Zu viele Treffer (mehr als ${MAX_SCAN}). Bitte mit weiteren Wörtern suchen.`);
  hits.sort((a, b) => (b.received ?? "").localeCompare(a.received ?? ""));
  return { mails: hits.slice(0, limit), total: localFilter ? hits.length : Math.max(total, hits.length) };
}

/** Fehler, bei denen es das Element für die KI schlicht nicht gibt. */
const NOT_FOUND = new Set(["ErrorItemNotFound", "ErrorInvalidId", "ErrorInvalidIdMalformed", "ErrorInvalidIdEmpty", "ErrorAccessDenied", "ErrorInvalidIdMonikerTooLong", "ErrorCorruptData"]);

const inFolder = (node: XmlNode | undefined, folderId: string) => child(node, "ParentFolderId")?.attributes.Id === folderId;

/**
 * Ein Element in zwei Schritten: erst Ordner und Art prüfen (`allowed`), dann den Inhalt holen. Es muss in genau diesem
 * Ordner liegen: Sonst käme die KI mit der Kennung aus einem gesperrten Ordner an dessen Inhalt. Was sie nicht sehen
 * darf, verlässt den Exchange-Server gar nicht erst. Als gelesen markiert wird nichts.
 */
async function getItem(ctx: ConnectorContext, mailbox: string, folderId: string, id: string, head: string[], allowed: (node: XmlNode) => boolean, properties: string): Promise<XmlNode | null> {
  const load = async (wanted: string) => {
    const message = await call(
      ctx,
      mailbox,
      `<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:BodyType>Text</t:BodyType><t:AdditionalProperties>${wanted}</t:AdditionalProperties></m:ItemShape><m:ItemIds><t:ItemId Id="${escapeXml(id)}"/></m:ItemIds></m:GetItem>`,
    );
    const node = child(message, "Items")?.children[0];
    return node && inFolder(node, folderId) && allowed(node) ? node : null;
  };
  try {
    const first = ["item:ParentFolderId", ...head].map(field).join("");
    return (await load(first)) && (await load(first + properties));
  } catch (error) {
    if (error instanceof EwsError && NOT_FOUND.has(error.code)) return null;
    throw error;
  }
}

/** Eine Mail mit Text und Liste der Anhänge. */
export async function getMail(ctx: ConnectorContext, mailbox: string, folderId: string, id: string): Promise<EwsMail | null> {
  const node = await getItem(
    ctx,
    mailbox,
    folderId,
    id,
    [],
    (item) => MAIL_ITEMS.has(item.local),
    ["item:Subject", "item:Body", "item:DateTimeReceived", "item:Size", "item:DisplayTo", "item:DisplayCc", "item:Attachments", "message:From", "message:ToRecipients", "message:CcRecipients", "message:ReplyTo", "message:IsRead"].map(field).join("") + FLAG,
  );
  return node && toMail(node);
}

/** Inhalt einer angehängten Datei. Die Kennung stammt immer aus getMail, nie von der KI. */
export async function getAttachment(ctx: ConnectorContext, mailbox: string, attachmentId: string): Promise<Uint8Array> {
  const message = await call(ctx, mailbox, `<m:GetAttachment><m:AttachmentIds><t:AttachmentId Id="${escapeXml(attachmentId)}"/></m:AttachmentIds></m:GetAttachment>`);
  return Buffer.from(all(message, "Content")[0]?.text ?? "", "base64");
}

// ---- Termine --------------------------------------------------------------------------------------------------------------

export interface EwsEvent extends CalendarEvent {
  id: string;
}

const EVENT_FIELDS = ["item:Subject", "item:Sensitivity", "calendar:Start", "calendar:End", "calendar:IsAllDayEvent", "calendar:Location", "calendar:IsCancelled", "calendar:CalendarItemType"];
/** Grenze von Exchange für eine Antwort. */
const MAX_EVENTS = 1000;
const HALF_DAY = 12 * 3_600_000;

const RESPONSES: Record<string, string> = { Accept: "zugesagt", Decline: "abgesagt", Tentative: "vorläufig", Unknown: "offen", NoResponseReceived: "offen", Organizer: "organisiert" };

/** Nur „Normal“ ist frei lesbar. „Persönlich“, „Privat“ und jeder unbekannte oder fehlende Wert zählen als privat. */
function visibility(node: XmlNode): CalendarEvent["visibility"] {
  const value = textOf(node, "Sensitivity");
  return value === "Normal" ? "public" : value === "Confidential" ? "confidential" : "private";
}

function toEvent(node: XmlNode, timezone: string): EwsEvent | null {
  const id = child(node, "ItemId")?.attributes.Id;
  const from = new Date(textOf(node, "Start"));
  const to = new Date(textOf(node, "End"));
  if (node.local !== "CalendarItem" || !id || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  // Ganztägig heißt bei Exchange: von Mitternacht bis Mitternacht in der Zeitzone des Erstellers. Der Mittag dieses
  // Tages fällt auch in der Zeitzone der Instanz auf den richtigen Tag.
  const allDay = textOf(node, "IsAllDayEvent") === "true";
  const first = localDate(new Date(from.getTime() + HALF_DAY), timezone);
  const last = localDate(new Date(to.getTime() - HALF_DAY), timezone);
  return {
    id,
    title: textOf(node, "Subject") || "(ohne Titel)",
    start: allDay ? { allDay: true, date: first } : { allDay: false, at: from },
    end: allDay ? { allDay: true, date: shiftDate(last < first ? first : last, 1) } : { allDay: false, at: to },
    location: textOf(node, "Location"),
    description: child(node, "Body")?.text.trim() ?? "",
    organizer: person(child(child(node, "Organizer"), "Mailbox")) || null,
    attendees: ["RequiredAttendees", "OptionalAttendees", "Resources"].flatMap((group) =>
      (child(node, group)?.children ?? []).map((entry) => ({ name: person(child(entry, "Mailbox")), status: RESPONSES[textOf(entry, "ResponseType")] ?? null })).filter((entry) => entry.name),
    ),
    visibility: visibility(node),
    cancelled: textOf(node, "IsCancelled") === "true",
    recurring: !["Single", ""].includes(textOf(node, "CalendarItemType")),
  };
}

/** Termine eines Zeitraums. Serien löst Exchange selbst auf (CalendarView). */
export async function findEvents(ctx: ConnectorContext, mailbox: string, folderId: string, from: Date, to: Date, timezone: string): Promise<EwsEvent[]> {
  const message = await call(
    ctx,
    mailbox,
    `<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>${EVENT_FIELDS.map(field).join("")}</t:AdditionalProperties></m:ItemShape><m:CalendarView MaxEntriesReturned="${MAX_EVENTS}" StartDate="${from.toISOString()}" EndDate="${to.toISOString()}"/><m:ParentFolderIds><t:FolderId Id="${escapeXml(folderId)}"/></m:ParentFolderIds></m:FindItem>`,
  );
  const root = child(message, "RootFolder");
  if (root?.attributes.IncludesLastItemInRange === "false") throw new UserFacingError("Zu viele Termine auf einmal. Bitte einen kürzeren Zeitraum wählen.");
  return (child(root, "Items")?.children ?? []).flatMap((node) => toEvent(node, timezone) ?? []);
}

/** Ein Termin mit Beschreibung und Teilnehmern. Von privaten und vertraulichen Terminen holt data-town den Inhalt nicht. */
export async function getEvent(ctx: ConnectorContext, mailbox: string, folderId: string, id: string, timezone: string): Promise<EwsEvent | null> {
  const load = (allowed: CalendarEvent["visibility"], properties: string[]) =>
    getItem(ctx, mailbox, folderId, id, ["item:Sensitivity"], (node) => node.local === "CalendarItem" && visibility(node) === allowed, properties.map(field).join(""));
  const node =
    (await load("public", [...EVENT_FIELDS.filter((uri) => uri !== "item:Sensitivity"), "item:Body", "calendar:Organizer", "calendar:RequiredAttendees", "calendar:OptionalAttendees", "calendar:Resources"])) ??
    (await load("confidential", ["calendar:Start", "calendar:End", "calendar:IsAllDayEvent", "calendar:CalendarItemType"]));
  return node && toEvent(node, timezone);
}
