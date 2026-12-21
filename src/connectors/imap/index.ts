import type { ImapFlow, ListResponse } from "imapflow";
import { z } from "zod";
import {
  AccessError,
  attributionFooter,
  levelAllows,
  UserFacingError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type DiscoveredObject,
  type HealthCheck,
  type SourceAccount,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { closeClient, imapConfig, isAuthFailure, openClient, probeServer, withMailbox } from "./client.js";
import { buildDraft, contentBytes, formatAddress, formatAddresses, htmlToText, isTextLike, parseMail } from "./mime.js";

/**
 * Mail-Connector (IMAP). Objekte: Postfächer mit ihren Ordnern als Baum (KONZEPT.md, Abschnitt 8,
 * „Mail und Nextcloud“). Persönliche Postfächer entstehen über die Kontozuordnung und gehören ihrer Person,
 * gemeinsame legt der Admin an.
 *
 * Stufen:
 * - 👁 Postfächer und Ordner auflisten, Mails suchen, Mail lesen, Anhang lesen (nicht in „Nur lesen“),
 * - ✏️ Entwurf speichern (nur im Entwürfe-Ordner, mit Fußzeile), markieren, verschieben,
 * - ⚡ Löschen: verschiebt in den Papierkorb des Postfachs.
 * Senden gibt es nicht: IMAP kann es nicht, und data-town spricht kein SMTP.
 */

const MAX_TEXT = 100_000;
/** Größte Mail, die data-town zum Lesen ganz abruft. */
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const CERT_WARN_DAYS = 14;

interface MailboxMeta {
  login: string;
  shared: boolean;
  delimiter: string;
  drafts: string | null;
  trash: string | null;
  [key: string]: unknown;
}

interface FolderMeta {
  login: string;
  path: string;
  delimiter: string;
  specialUse: string | null;
  noselect: boolean;
  [key: string]: unknown;
}

export function mailboxExternalId(login: string): string {
  return `mbx:${login.toLowerCase()}`;
}

function displayPath(folder: Pick<ListResponse, "path" | "delimiter">): string {
  return folder.delimiter ? folder.path.split(folder.delimiter).join("/") : folder.path;
}

/** Login und IMAP-Pfad eines Objekts. Ein Postfach steht für seinen Posteingang. */
function locate(object: SourceObject): { login: string; path: string; mailbox: boolean } {
  if (object.kind === "mailbox") return { login: (object.metadata as MailboxMeta).login, path: "INBOX", mailbox: true };
  const meta = object.metadata as FolderMeta;
  return { login: meta.login, path: meta.path, mailbox: false };
}

function single(target: ToolTarget): { object: SourceObject; extra: Record<string, SourceObject> } {
  if (!("object" in target)) throw new Error("Werkzeug erwartet einen Ordner.");
  return { object: target.object, extra: target.extra ?? {} };
}

function truncate(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt, ${text.length} Zeichen insgesamt]` : text;
}

function dateText(value: Date | string | undefined | null): string {
  if (!value) return "–";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().replace("T", " ").slice(0, 16);
}

function flagText(flags: Set<string> | undefined): string {
  if (!flags) return "–";
  const labels = [flags.has("\\Seen") ? "gelesen" : "ungelesen"];
  if (flags.has("\\Flagged")) labels.push("Fahne");
  if (flags.has("\\Answered")) labels.push("beantwortet");
  if (flags.has("\\Draft")) labels.push("Entwurf");
  return labels.join(", ");
}

// ---- Bestand der Quelle (für Zustand und Synchronisierung) --------------------------------------------------------

interface AccountScan {
  account: SourceAccount;
  folders?: ListResponse[];
  /** auth = abgelehnt, missing = kein App-Passwort, other = Netzwerk o.ä. */
  error?: "auth" | "missing" | "other";
  message?: string;
}

/** Ein Durchgang pro Synchronisierung: Zustand und Struktur nutzen dieselben Anmeldungen. */
const scans = new WeakMap<object, Promise<AccountScan[]>>();

function scan(ctx: ConnectorContext): Promise<AccountScan[]> {
  let pending = scans.get(ctx);
  if (!pending) {
    pending = runScan(ctx);
    scans.set(ctx, pending);
  }
  return pending;
}

async function runScan(ctx: ConnectorContext): Promise<AccountScan[]> {
  const config = imapConfig(ctx);
  const results: AccountScan[] = [];
  for (const account of await ctx.accounts.list()) {
    const secret = config.mode === "app_password" ? await ctx.accounts.secret(account.id) : null;
    if (config.mode === "app_password" && !secret) {
      await ctx.accounts.report(account.id, "missing", null);
      results.push({ account, error: "missing" });
      continue;
    }
    let client: ImapFlow | null = null;
    try {
      client = await openClient(ctx, account.login, secret);
      const folders = await client.list();
      await ctx.accounts.report(account.id, "ok", null);
      results.push({ account, folders });
    } catch (error) {
      if (isAuthFailure(error)) {
        await ctx.accounts.report(account.id, "invalid", config.mode === "master" ? "Postfach nicht gefunden oder Anmeldung abgelehnt" : "Anmeldung abgelehnt");
        results.push({ account, error: "auth" });
      } else {
        results.push({ account, error: "other", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (client) await closeClient(client);
    }
  }
  return results;
}

function specialFolder(folders: ListResponse[], use: string): ListResponse | undefined {
  return folders.find((folder) => folder.specialUse === use);
}

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  const config = imapConfig(ctx);
  const checks: HealthCheck[] = [];
  const probe = await probeServer(config);
  if (!probe.reachable) {
    checks.push({ id: "access", label: "Erreichbar", status: "red", message: `${config.host}:${config.port} antwortet nicht: ${probe.error ?? "unbekannter Fehler"}` });
    return checks;
  }
  const where = `${config.host}:${config.port}, ${config.security === "tls" ? "TLS" : config.security === "starttls" ? "STARTTLS" : "unverschlüsselt"}`;
  checks.push({ id: "reach", label: "Erreichbar", status: "green", message: where });

  if (config.security === "none") {
    checks.push({ id: "certificate", label: "Verschlüsselung", status: "yellow", message: "Unverschlüsselt. Nur für Testumgebungen gedacht." });
  } else if (!probe.certificate) {
    checks.push({ id: "certificate", label: "Zertifikat", status: "red", message: probe.error ?? "Kein Zertifikat erhalten." });
  } else {
    const days = Math.floor((probe.certificate.validTo.getTime() - Date.now()) / 86_400_000);
    const until = probe.certificate.validTo.toISOString().slice(0, 10);
    if (days < 0) checks.push({ id: "certificate", label: "Zertifikat", status: "red", message: `Abgelaufen am ${until}.` });
    else if (!probe.certificate.authorized && !config.allowSelfSigned) {
      checks.push({ id: "certificate", label: "Zertifikat", status: "red", message: `Nicht vertrauenswürdig (${probe.certificate.authorizationError ?? "unbekannt"}).` });
    } else if (days < CERT_WARN_DAYS) {
      checks.push({ id: "certificate", label: "Zertifikat", status: "yellow", message: `Läuft in ${days} Tagen ab (${until}).` });
    } else if (!probe.certificate.authorized) {
      checks.push({ id: "certificate", label: "Zertifikat", status: "yellow", message: `Selbst signiert, gültig bis ${until}. Nur für Testumgebungen gedacht.` });
    } else {
      checks.push({ id: "certificate", label: "Zertifikat", status: "green", message: `Gültig bis ${until}.` });
    }
  }

  const results = await scan(ctx);
  const personal = results.filter((result) => result.account.userId).length;
  const shared = results.length - personal;
  const ok = results.filter((result) => result.folders);

  // Zugang: bei A der Master-User (lehnt der Server jedes Postfach ab, ist der Zugang ungültig).
  if (config.mode === "master") {
    if (results.length === 0) {
      checks.push({ id: "access", label: "Zugang", status: "yellow", message: "Noch kein Postfach zugeordnet. Der Master-User wird mit dem ersten Postfach geprüft." });
    } else if (ok.length === 0 && results.every((result) => result.error === "auth")) {
      checks.push({ id: "access", label: "Zugang", status: "red", message: "Der Mailserver lehnt den Master-User für alle Postfächer ab." });
    } else if (ok.length === 0) {
      checks.push({ id: "access", label: "Zugang", status: "red", message: results[0]?.message ?? "Anmeldung nicht möglich." });
    } else {
      checks.push({ id: "access", label: "Zugang", status: "green", message: "Master-User angemeldet." });
    }
  } else {
    checks.push({ id: "access", label: "Zugang", status: "green", message: "Anmeldung pro Postfach mit App-Passwort." });
  }

  // Konten aus der Kontozuordnung.
  const failed = results.filter((result) => result.error);
  const missing = failed.filter((result) => result.error === "missing").length;
  const invalid = failed.filter((result) => result.error === "auth").length;
  const other = failed.filter((result) => result.error === "other").length;
  const accountText = `${personal} persönliche${shared ? `, ${shared} gemeinsame` : ""} Postfächer`;
  if (results.length === 0) {
    checks.push({ id: "accounts", label: "Konten", status: "yellow", message: "Noch kein Postfach. Persönliche Postfächer entstehen über die Kontozuordnung." });
  } else if (failed.length) {
    const parts = [
      missing ? `${missing} ohne App-Passwort` : null,
      invalid ? `${invalid} mit abgelehnter Anmeldung` : null,
      other ? `${other} nicht erreichbar` : null,
    ].filter(Boolean);
    checks.push({ id: "accounts", label: "Konten", status: "yellow", message: `${accountText}, davon ${parts.join(", ")}.` });
  } else {
    checks.push({ id: "accounts", label: "Konten", status: "green", message: `${accountText}, alle erreichbar.` });
  }

  // Schreibziele nur, wenn die Einstellung sie braucht.
  const level = ctx.source.accessLevel ?? "read";
  if (levelAllows(level, "draft") && ok.length) {
    const withoutDrafts = ok.filter((result) => !specialFolder(result.folders!, "\\Drafts")).length;
    checks.push(
      withoutDrafts
        ? { id: "drafts", label: "Entwürfe-Ordner", status: "yellow", message: `Bei ${withoutDrafts} von ${ok.length} Postfächern fehlt der Entwürfe-Ordner.` }
        : { id: "drafts", label: "Entwürfe-Ordner", status: "green", message: "In allen Postfächern vorhanden." },
    );
  }
  if (level === "execute" && ok.length) {
    const withoutTrash = ok.filter((result) => !specialFolder(result.folders!, "\\Trash")).length;
    checks.push(
      withoutTrash
        ? { id: "trash", label: "Papierkorb", status: "yellow", message: `Bei ${withoutTrash} von ${ok.length} Postfächern fehlt der Papierkorb.` }
        : { id: "trash", label: "Papierkorb", status: "green", message: "In allen Postfächern vorhanden." },
    );
  }
  checks.push({
    id: "permissions",
    label: "Rechte",
    status: "green",
    message:
      config.mode === "master"
        ? "Hinweis: Beim Master-User lässt sich „mehr Rechte als vorgesehen“ nicht prüfen. Er erreicht jedes Postfach des Servers; data-town nutzt nur zugeordnete."
        : "App-Passwörter gelten nur für das eigene Postfach.",
  });
  return checks;
}

async function listObjects(ctx: ConnectorContext): Promise<{ objects: DiscoveredObject[]; keepUnder: string[] }> {
  const objects: DiscoveredObject[] = [];
  const keepUnder: string[] = [];
  const config = imapConfig(ctx);
  for (const result of await scan(ctx)) {
    const { account } = result;
    const root = mailboxExternalId(account.login);
    if (!result.folders) {
      // Ohne Passwort oder bei Netzproblemen bleibt das Bekannte stehen. Lehnt der Server beim Master-User ein
      // einzelnes Postfach ab, gibt es es nicht mehr.
      if (result.error !== "auth" || config.mode === "app_password") keepUnder.push(root);
      continue;
    }
    const folders = result.folders.filter((folder) => !folder.flags?.has("\\NonExistent"));
    const delimiter = folders.find((folder) => folder.delimiter)?.delimiter ?? "/";
    const meta: MailboxMeta = {
      login: account.login,
      shared: account.userId === null,
      delimiter,
      drafts: specialFolder(folders, "\\Drafts")?.path ?? null,
      trash: specialFolder(folders, "\\Trash")?.path ?? null,
    };
    objects.push({
      externalId: root,
      kind: "mailbox",
      name: account.login,
      metadata: meta,
      ownerUserId: account.userId,
      // Persönliche Postfächer sind personenbezogen (KONZEPT.md, Abschnitt 8).
      initialClassification: account.userId ? "personal" : "unclassified",
    });
    const known = new Set(folders.map((folder) => folder.path));
    for (const folder of folders) {
      const parentPath = folder.parentPath && known.has(folder.parentPath) ? folder.parentPath : null;
      const folderMeta: FolderMeta = {
        login: account.login,
        path: folder.path,
        delimiter: folder.delimiter || delimiter,
        specialUse: folder.specialUse ?? null,
        noselect: Boolean(folder.flags?.has("\\Noselect")),
      };
      objects.push({
        externalId: `${root}/${folder.path}`,
        kind: "folder",
        name: `${account.login}/${displayPath(folder)}`,
        metadata: folderMeta,
        parentExternalId: parentPath ? `${root}/${parentPath}` : root,
        ownerUserId: account.userId,
      });
    }
  }
  return { objects, keepUnder };
}

// ---- Werkzeuge ---------------------------------------------------------------------------------------------------

const folderParam = z
  .string()
  .min(1)
  .max(500)
  .describe('Ordner als "postfach/Pfad", z.B. "anna@firma.de/INBOX". Ein Postfach allein steht für seinen Posteingang.');
const uidParam = z.number().int().min(1).describe("UID der Mail aus der Suche");
const uidsParam = z.array(z.number().int().min(1)).min(1).max(100).describe("UIDs der Mails aus der Suche");
const limitParam = z.number().int().min(1).max(100).default(20).describe("Höchstzahl der Ergebnisse (1–100)");
const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datum als JJJJ-MM-TT").optional();

interface FetchedMail {
  uid: number;
  flags?: Set<string>;
  size?: number;
  internalDate?: Date | string;
  source?: Buffer;
  headers?: Buffer;
}

async function fetchSource(client: ImapFlow, uid: number, label: string): Promise<FetchedMail> {
  const message = (await client.fetchOne(String(uid), { uid: true, flags: true, size: true, internalDate: true }, { uid: true })) as FetchedMail | false;
  if (!message) throw new UserFacingError(`Mail ${uid} in ${label} nicht gefunden.`);
  if ((message.size ?? 0) > MAX_SOURCE_BYTES) throw new UserFacingError(`Mail ${uid} ist zu groß (${Math.round((message.size ?? 0) / 1048576)} MB).`);
  const full = (await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })) as FetchedMail | false;
  if (!full || !full.source) throw new UserFacingError(`Mail ${uid} in ${label} nicht gefunden.`);
  return { ...message, source: full.source };
}

async function openFolder(client: ImapFlow, path: string, label: string, readOnly: boolean): Promise<void> {
  try {
    await client.mailboxOpen(path, { readOnly });
  } catch {
    throw new UserFacingError(`Ordner ${label} lässt sich nicht öffnen.`);
  }
}

const readTools: ToolDefinition[] = [
  {
    name: "mail_list_folders",
    actionId: "folders.list",
    title: "Mail: Postfächer und Ordner auflisten",
    description: "Listet die Postfächer und Ordner, die für diesen Zugang freigegeben sind, mit Entwürfe-Ordner und Papierkorb.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object): ConnectorDocument => {
        if (object.kind === "mailbox") {
          const meta = object.metadata as MailboxMeta;
          return {
            id: `mailbox:${object.name}`,
            title: object.name,
            objectExternalId: object.externalId,
            text: [
              `Postfach ${object.name} (${meta.shared ? "gemeinsam" : "persönlich"})`,
              `Posteingang: ${object.name}/INBOX`,
              meta.drafts ? `Entwürfe: ${object.name}/${meta.drafts.split(meta.delimiter).join("/")}` : "Entwürfe: kein Entwürfe-Ordner",
            ].join("\n"),
          };
        }
        const meta = object.metadata as FolderMeta;
        return {
          id: `folder:${object.name}`,
          title: object.name,
          objectExternalId: object.externalId,
          text: [object.name, meta.specialUse ? `Besonderer Ordner: ${meta.specialUse.replace("\\", "")}` : null, meta.noselect ? "Nur Container, enthält keine Mails" : null]
            .filter(Boolean)
            .join("\n"),
        };
      });
    },
  },
  {
    name: "mail_search",
    actionId: "messages.search",
    title: "Mail: Mails suchen",
    description:
      "Sucht Mails in einem freigegebenen Ordner, neueste zuerst. Liefert Absender, Betreff, Datum und UID; den Inhalt liest mail_read.",
    objectParam: "folder",
    inputSchema: {
      folder: folderParam,
      from: z.string().max(200).optional().describe("Absender enthält"),
      to: z.string().max(200).optional().describe("Empfänger enthält"),
      subject: z.string().max(200).optional().describe("Betreff enthält"),
      text: z.string().max(200).optional().describe("Text enthält (Betreff, Kopf und Inhalt)"),
      since: dateParam.describe("Ab Datum (JJJJ-MM-TT)"),
      before: dateParam.describe("Vor Datum (JJJJ-MM-TT)"),
      unread: z.boolean().optional().describe("Nur ungelesene"),
      flagged: z.boolean().optional().describe("Nur mit Fahne"),
      limit: limitParam,
    },
    async run(ctx, input, target) {
      const { object } = single(target);
      const { login, path } = locate(object);
      return withMailbox(ctx, login, async (client) => {
        await openFolder(client, path, object.name, true);
        const query: Record<string, unknown> = {};
        if (input.from) query.from = String(input.from);
        if (input.to) query.to = String(input.to);
        if (input.subject) query.subject = String(input.subject);
        if (input.text) query.text = String(input.text);
        if (input.since) query.since = new Date(`${String(input.since)}T00:00:00Z`);
        if (input.before) query.before = new Date(`${String(input.before)}T00:00:00Z`);
        if (input.unread) query.seen = false;
        if (input.flagged) query.flagged = true;
        if (Object.keys(query).length === 0) query.all = true;
        const found = ((await client.search(query, { uid: true })) || []).sort((a, b) => b - a);
        const limit = Number(input.limit ?? 20);
        const shown = found.slice(0, limit);
        if (shown.length === 0) return [];
        const messages: FetchedMail[] = [];
        for await (const message of client.fetch(shown.join(","), {
          uid: true,
          flags: true,
          size: true,
          internalDate: true,
          headers: ["from", "to", "cc", "subject", "date", "message-id"],
        }, { uid: true })) {
          messages.push(message as unknown as FetchedMail);
        }
        messages.sort((a, b) => b.uid - a.uid);
        const documents: ConnectorDocument[] = [];
        for (const message of messages) {
          const head = await parseMail(Buffer.concat([message.headers ?? Buffer.alloc(0), Buffer.from("\r\n")]));
          documents.push({
            id: `mail:${object.name}#${message.uid}`,
            title: head.subject || "(ohne Betreff)",
            updatedAt: head.date ?? undefined,
            text: [
              `UID: ${message.uid}`,
              `Von: ${formatAddress(head.from)}`,
              `An: ${formatAddresses(head.to)}`,
              ...(head.cc?.length ? [`Cc: ${formatAddresses(head.cc)}`] : []),
              `Datum: ${dateText(head.date ?? message.internalDate)}`,
              `Betreff: ${head.subject || "(ohne Betreff)"}`,
              `Status: ${flagText(message.flags)} · ${Math.ceil((message.size ?? 0) / 1024)} KB`,
            ].join("\n"),
            extra: found.length > shown.length && documents.length === 0 ? { truncatedFrom: found.length } : undefined,
          });
        }
        return documents;
      });
    },
  },
  {
    name: "mail_read",
    actionId: "messages.read",
    title: "Mail: Mail lesen",
    description: "Liest eine Mail (Kopf und Text) aus einem freigegebenen Ordner. Anhänge werden nur aufgelistet. Markiert die Mail nicht als gelesen.",
    objectParam: "folder",
    inputSchema: { folder: folderParam, uid: uidParam },
    async run(ctx, input, target) {
      const { object } = single(target);
      const { login, path } = locate(object);
      return withMailbox(ctx, login, async (client) => {
        await openFolder(client, path, object.name, true);
        const message = await fetchSource(client, Number(input.uid), object.name);
        const mail = await parseMail(message.source!);
        const body = mail.text?.trim() ? mail.text : mail.html ? htmlToText(mail.html) : "";
        const attachments = mail.attachments.map(
          (attachment, index) =>
            `${index + 1}. ${attachment.filename ?? "(ohne Namen)"} · ${attachment.mimeType} · ${Math.ceil(contentBytes(attachment.content).byteLength / 1024)} KB`,
        );
        return [
          {
            id: `mail:${object.name}#${message.uid}`,
            logRef: `uid:${message.uid}`,
            title: mail.subject || "(ohne Betreff)",
            updatedAt: mail.date ?? undefined,
            text: truncate(
              [
                `Von: ${formatAddress(mail.from)}`,
                `An: ${formatAddresses(mail.to)}`,
                ...(mail.cc?.length ? [`Cc: ${formatAddresses(mail.cc)}`] : []),
                ...(mail.replyTo?.length ? [`Antwort an: ${formatAddresses(mail.replyTo)}`] : []),
                `Datum: ${dateText(mail.date ?? message.internalDate)}`,
                `Betreff: ${mail.subject || "(ohne Betreff)"}`,
                `Status: ${flagText(message.flags)}`,
                ...(attachments.length ? [`Anhänge (mit mail_read_attachment lesbar):`, ...attachments] : []),
                "",
                body || "(kein Text)",
              ].join("\n"),
            ),
          },
        ];
      });
    },
  },
  {
    name: "mail_read_attachment",
    actionId: "attachments.read",
    title: "Mail: Anhang lesen",
    description: "Liest einen Anhang einer Mail. Text-Formate kommen als Text, andere nur mit Name, Typ und Größe.",
    objectParam: "folder",
    inputSchema: {
      folder: folderParam,
      uid: uidParam,
      attachment: z.number().int().min(1).describe("Nummer des Anhangs aus mail_read (ab 1)"),
    },
    async run(ctx, input, target) {
      const { object } = single(target);
      const { login, path } = locate(object);
      return withMailbox(ctx, login, async (client) => {
        await openFolder(client, path, object.name, true);
        const message = await fetchSource(client, Number(input.uid), object.name);
        const mail = await parseMail(message.source!);
        const index = Number(input.attachment) - 1;
        const attachment = mail.attachments[index];
        if (!attachment) throw new UserFacingError(`Die Mail hat keinen Anhang Nummer ${index + 1}.`);
        const bytes = contentBytes(attachment.content);
        const name = attachment.filename ?? "(ohne Namen)";
        const head = `Anhang ${index + 1}: ${name} · ${attachment.mimeType} · ${Math.ceil(bytes.byteLength / 1024)} KB`;
        const text = isTextLike(attachment.mimeType, attachment.filename)
          ? `${head}\n\n${truncate(new TextDecoder("utf-8").decode(bytes))}`
          : `${head}\n\nDieses Format liefert data-town nicht als Text.`;
        return [{ id: `attachment:${object.name}#${message.uid}/${index + 1}`, logRef: `uid:${message.uid}`, title: name, text }];
      });
    },
  },
];

const writeTools: ToolDefinition[] = [
  {
    name: "mail_save_draft",
    actionId: "drafts.save",
    title: "Mail: Entwurf speichern",
    description:
      "Legt einen Entwurf im Entwürfe-Ordner des Postfachs ab, neu oder als Antwort auf eine Mail. Es wird nichts gesendet: Ein Mensch prüft und sendet den Entwurf selbst.",
    objectParam: "mailbox",
    alsoRequires: [{ param: "replyToFolder", level: "read" }],
    inputSchema: {
      mailbox: z.string().min(1).max(320).describe('Postfach, z.B. "anna@firma.de"'),
      to: z.array(z.string().min(3).max(320)).max(50).default([]).describe('Empfänger, z.B. "Max Muster <max@kunde.de>"'),
      cc: z.array(z.string().min(3).max(320)).max(50).default([]).describe("Kopie an"),
      subject: z.string().max(500).default("").describe("Betreff; bei einer Antwort ohne Angabe „Re: …“"),
      body: z.string().min(1).max(200_000).describe("Text des Entwurfs (reiner Text)"),
      replyToFolder: z.string().max(500).optional().describe("Bei einer Antwort: Ordner der ursprünglichen Mail"),
      replyToUid: z.number().int().min(1).optional().describe("Bei einer Antwort: UID der ursprünglichen Mail"),
    },
    async run(ctx, input, target) {
      const { object, extra } = single(target);
      if (object.kind !== "mailbox") throw new UserFacingError("Entwürfe gehören in ein Postfach, bitte das Postfach angeben (ohne Ordner).");
      const meta = object.metadata as MailboxMeta;
      const replyFolder = extra.replyToFolder;
      if (input.replyToUid && !replyFolder) throw new UserFacingError("Für eine Antwort bitte auch replyToFolder angeben.");
      if (replyFolder && locate(replyFolder).login.toLowerCase() !== meta.login.toLowerCase()) {
        throw new UserFacingError("Die ursprüngliche Mail muss im selben Postfach liegen.");
      }
      return withMailbox(ctx, meta.login, async (client) => {
        const drafts = meta.drafts ?? specialFolder(await client.list(), "\\Drafts")?.path ?? null;
        if (!drafts) throw new UserFacingError(`Das Postfach ${meta.login} hat keinen Entwürfe-Ordner.`);
        let to = (input.to as string[] | undefined) ?? [];
        let subject = String(input.subject ?? "");
        let inReplyTo: string | null = null;
        let references: string | null = null;
        if (replyFolder && input.replyToUid) {
          const { path } = locate(replyFolder);
          await openFolder(client, path, replyFolder.name, true);
          const original = await fetchSource(client, Number(input.replyToUid), replyFolder.name);
          const mail = await parseMail(original.source!);
          inReplyTo = mail.messageId ?? null;
          references = [mail.references, mail.messageId].filter(Boolean).join(" ") || null;
          if (to.length === 0) {
            const answerTo = mail.replyTo?.length ? mail.replyTo : mail.from ? [mail.from] : [];
            to = answerTo.flatMap((address) => (address.address ? [address.name ? `${address.name} <${address.address}>` : address.address] : []));
          }
          if (!subject) subject = /^re:/i.test(mail.subject ?? "") ? (mail.subject ?? "") : `Re: ${mail.subject ?? ""}`;
        }
        const body = `${String(input.body)}\n\n-- \n${attributionFooter(ctx)}`;
        const { raw } = buildDraft({
          from: meta.login.includes("@") ? meta.login : null,
          to,
          cc: (input.cc as string[] | undefined) ?? [],
          subject,
          body,
          inReplyTo,
          references,
        });
        const appended = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);
        const uid = appended && typeof appended === "object" && "uid" in appended ? appended.uid : undefined;
        const draftsName = `${meta.login}/${drafts.split(meta.delimiter).join("/")}`;
        return [
          {
            id: `draft:${draftsName}${uid ? `#${uid}` : ""}`,
            ...(uid ? { logRef: `draft:${uid}` } : {}),
            title: subject || "(ohne Betreff)",
            text: `Entwurf gespeichert in ${draftsName}${uid ? ` (UID ${uid})` : ""}. Er wurde nicht gesendet.${to.length ? ` Empfänger: ${to.length}.` : " Noch ohne Empfänger."}`,
          },
        ];
      });
    },
  },
  {
    name: "mail_mark",
    actionId: "messages.flag",
    title: "Mail: markieren",
    description: "Markiert Mails als gelesen oder ungelesen und setzt oder entfernt die Fahne.",
    objectParam: "folder",
    inputSchema: {
      folder: folderParam,
      uids: uidsParam,
      seen: z.boolean().optional().describe("true = gelesen, false = ungelesen"),
      flagged: z.boolean().optional().describe("true = Fahne setzen, false = Fahne entfernen"),
    },
    async run(ctx, input, target) {
      const { object } = single(target);
      const { login, path } = locate(object);
      if (input.seen === undefined && input.flagged === undefined) throw new UserFacingError("Bitte seen oder flagged angeben.");
      const uids = (input.uids as number[]).join(",");
      return withMailbox(ctx, login, async (client) => {
        await openFolder(client, path, object.name, false);
        const add: string[] = [];
        const remove: string[] = [];
        if (input.seen !== undefined) (input.seen ? add : remove).push("\\Seen");
        if (input.flagged !== undefined) (input.flagged ? add : remove).push("\\Flagged");
        if (add.length) await client.messageFlagsAdd(uids, add, { uid: true });
        if (remove.length) await client.messageFlagsRemove(uids, remove, { uid: true });
        return [{ id: `flags:${object.name}#${uids}`, logRef: `uid:${uids}`, title: "Markiert", text: `${(input.uids as number[]).length} Mail(s) in ${object.name} markiert.` }];
      });
    },
  },
  {
    name: "mail_move",
    actionId: "messages.move",
    title: "Mail: verschieben",
    description: "Verschiebt Mails in einen anderen Ordner desselben Postfachs. Beide Ordner brauchen das Recht ✏️.",
    objectParam: "folder",
    alsoRequires: [{ param: "targetFolder", level: "draft" }],
    inputSchema: { folder: folderParam, uids: uidsParam, targetFolder: folderParam.describe("Zielordner im selben Postfach") },
    async run(ctx, input, target) {
      const { object, extra } = single(target);
      const destination = extra.targetFolder;
      if (!destination) throw new UserFacingError("Bitte targetFolder angeben.");
      const from = locate(object);
      const to = locate(destination);
      if (from.login.toLowerCase() !== to.login.toLowerCase()) throw new UserFacingError("Verschieben geht nur innerhalb eines Postfachs.");
      if (from.path === to.path) throw new UserFacingError("Quelle und Ziel sind derselbe Ordner.");
      const uids = (input.uids as number[]).join(",");
      return withMailbox(ctx, from.login, async (client) => {
        await openFolder(client, from.path, object.name, false);
        const moved = await client.messageMove(uids, to.path, { uid: true });
        const count = moved && typeof moved === "object" && moved.uidMap ? moved.uidMap.size : (input.uids as number[]).length;
        return [{ id: `move:${object.name}#${uids}->${destination.name}`, logRef: `uid:${uids}`, title: "Verschoben", text: `${count} Mail(s) nach ${destination.name} verschoben.` }];
      });
    },
  },
  {
    name: "mail_delete",
    actionId: "messages.delete",
    title: "Mail: löschen (in den Papierkorb)",
    description: "Verschiebt Mails in den Papierkorb des Postfachs. Endgültig gelöscht wird nichts.",
    objectParam: "folder",
    inputSchema: { folder: folderParam, uids: uidsParam },
    async run(ctx, input, target) {
      const { object } = single(target);
      const { login, path } = locate(object);
      const uids = (input.uids as number[]).join(",");
      return withMailbox(ctx, login, async (client) => {
        const trash = specialFolder(await client.list(), "\\Trash")?.path ?? null;
        if (!trash) throw new UserFacingError(`Das Postfach ${login} hat keinen Papierkorb.`);
        if (trash === path) throw new UserFacingError("Die Mails liegen schon im Papierkorb. Endgültig löschen kann data-town nicht.");
        await openFolder(client, path, object.name, false);
        await client.messageMove(uids, trash, { uid: true });
        return [{ id: `trash:${object.name}#${uids}`, logRef: `uid:${uids}`, title: "In den Papierkorb", text: `${(input.uids as number[]).length} Mail(s) in den Papierkorb verschoben.` }];
      });
    },
  },
];

export const imapConnector: Connector = {
  kind: "imap",
  label: "Mail",
  actions: [
    { id: "folders.list", label: "Postfächer und Ordner auflisten", level: "read" },
    { id: "messages.search", label: "Mails suchen", level: "read" },
    { id: "messages.read", label: "Mail lesen", level: "read" },
    { id: "attachments.read", label: "Anhang lesen", level: "read", excludedFromReadOnly: true },
    { id: "drafts.save", label: "Entwurf speichern", level: "draft" },
    { id: "messages.flag", label: "Markieren (gelesen, Fahne)", level: "draft" },
    { id: "messages.move", label: "Verschieben", level: "draft" },
    { id: "messages.delete", label: "Löschen (in den Papierkorb)", level: "execute" },
  ],
  tools: [...readTools, ...writeTools],
  healthCheck,
  listObjects,

  async findAccounts(ctx, candidates) {
    if (imapConfig(ctx).mode !== "master") return [];
    const found: { userId: string; login: string }[] = [];
    for (const candidate of candidates) {
      let client: ImapFlow | null = null;
      try {
        client = await openClient(ctx, candidate.email);
        found.push({ userId: candidate.userId, login: candidate.email });
      } catch (error) {
        if (!isAuthFailure(error)) throw error;
      } finally {
        if (client) await closeClient(client);
      }
    }
    return found;
  },

  async verifyAccount(ctx, login, secret) {
    let client: ImapFlow | null = null;
    try {
      client = await openClient(ctx, login, secret);
    } catch (error) {
      if (isAuthFailure(error)) {
        throw new AccessError(
          imapConfig(ctx).mode === "master"
            ? `Der Mailserver kennt kein Postfach ${login} oder lehnt den Master-User ab.`
            : `Anmeldung an ${login} abgelehnt. Bitte Login und Passwort prüfen.`,
        );
      }
      throw error;
    } finally {
      if (client) await closeClient(client);
    }
  },
};
