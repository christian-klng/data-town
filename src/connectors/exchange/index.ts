import { createHash } from "node:crypto";
import { z } from "zod";
import { nameSegment, uniqueName } from "../http.js";
import { CALENDAR_KIND } from "../nextcloud/calendar.js";
import { isTextLike } from "../imap/mime.js";
import { httpsCertificate } from "../nextcloud/dav.js";
import {
  AccessError,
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
import { exchangeCalendarActions, exchangeCalendarTools } from "./calendar.js";
import { checkMailbox, exchangeConfig, findMails, getAttachment, getMail, inMailbox, isMailboxDenied, listFolders, SPECIAL_FOLDERS, type EwsFolder, type EwsMail, type FolderMeta } from "./ews.js";

/**
 * Exchange-Connector für eigene Server (KONZEPT.md, Abschnitt 8, „Exchange (eigener Server)“): Mail und Kalender, nur 👁.
 * Objekte: Postfächer mit ihren Mail-Ordnern als Baum, wie bei der Mail-Quelle. Postfächer kommen aus der
 * Kontozuordnung, gemeinsame legt der Admin an. Ordner sind an ihrer Kennung erkannt: Umbenennen und Verschieben in
 * Outlook lässt Einstufung und Rechte stehen. Kalender sind flache Objekte neben dem Postfach (calendar.ts).
 */

const MAX_TEXT = 100_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const CERT_WARN_DAYS = 14;

interface MailboxMeta {
  login: string;
  [key: string]: unknown;
}

const mailboxId = (login: string) => `mbx:${login.toLowerCase()}`;

// ---- Bestand der Quelle ---------------------------------------------------------------------------------------------

interface AccountScan {
  account: SourceAccount;
  folders?: EwsFolder[];
  /** denied = Postfach fehlt oder ist für das Dienstkonto nicht freigegeben, other = Netzwerk o.ä. */
  error?: "denied" | "other";
  message?: string;
}

/** Ein Durchgang pro Synchronisierung: Zustand und Struktur nutzen dieselben Abfragen. */
const scans = new WeakMap<object, Promise<AccountScan[]>>();

function scan(ctx: ConnectorContext): Promise<AccountScan[]> {
  let pending = scans.get(ctx);
  if (!pending) {
    pending = runScan(ctx);
    scans.set(ctx, pending);
  }
  return pending;
}

/** Wirft AccessError sofort weiter: Jeder weitere Versuch mit falschem Passwort könnte das Dienstkonto sperren. */
async function runScan(ctx: ConnectorContext): Promise<AccountScan[]> {
  const results: AccountScan[] = [];
  for (const account of await ctx.accounts.list()) {
    try {
      const folders = await listFolders(ctx, account.login);
      await ctx.accounts.report(account.id, "ok", null);
      results.push({ account, folders });
    } catch (error) {
      if (error instanceof AccessError) throw error;
      if (isMailboxDenied(error)) {
        await ctx.accounts.report(account.id, "invalid", "Postfach nicht gefunden oder für das Dienstkonto nicht freigegeben");
        results.push({ account, error: "denied" });
      } else {
        results.push({ account, error: "other", message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return results;
}

async function certificateCheck(url: string): Promise<HealthCheck> {
  if (!url.startsWith("https:")) return { id: "certificate", label: "Verschlüsselung", status: "yellow", message: "Unverschlüsselt (http). Nur für Testumgebungen gedacht." };
  const cert = await httpsCertificate(url);
  if (!("validTo" in cert)) return { id: "certificate", label: "Zertifikat", status: "red", message: cert.error };
  const days = Math.floor((cert.validTo.getTime() - Date.now()) / 86_400_000);
  const until = cert.validTo.toISOString().slice(0, 10);
  if (days < 0) return { id: "certificate", label: "Zertifikat", status: "red", message: `Abgelaufen am ${until}.` };
  if (!cert.authorized) return { id: "certificate", label: "Zertifikat", status: "red", message: `Nicht vertrauenswürdig (${cert.error ?? "unbekannt"}).` };
  return days < CERT_WARN_DAYS
    ? { id: "certificate", label: "Zertifikat", status: "yellow", message: `Läuft in ${days} Tagen ab (${until}).` }
    : { id: "certificate", label: "Zertifikat", status: "green", message: `Gültig bis ${until}.` };
}

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [await certificateCheck(exchangeConfig(ctx).url)];
  let results: AccountScan[];
  try {
    results = await scan(ctx);
  } catch (error) {
    return [...checks, { id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
  const ok = results.filter((result) => result.folders).length;
  const denied = results.filter((result) => result.error === "denied").length;
  const other = results.filter((result) => result.error === "other");
  if (!results.length) {
    checks.push({ id: "access", label: "Zugang", status: "yellow", message: "Noch kein Postfach zugeordnet. Das Dienstkonto wird mit dem ersten Postfach geprüft." });
  } else if (!ok) {
    checks.push({
      id: "access",
      label: "Zugang",
      status: "red",
      message: other[0]?.message ?? "Das Dienstkonto erreicht keines der Postfächer. Bitte in Exchange die Rolle ApplicationImpersonation und ihre Begrenzung prüfen.",
    });
  } else {
    checks.push({ id: "access", label: "Zugang", status: "green", message: "Dienstkonto angemeldet." });
  }
  const count = results.length === 1 ? "1 Postfach" : `${results.length} Postfächer`;
  const failed = [denied ? `${denied} nicht gefunden oder nicht freigegeben` : "", other.length ? `${other.length} nicht erreichbar` : ""].filter(Boolean);
  checks.push(
    results.length === 0
      ? { id: "accounts", label: "Konten", status: "yellow", message: "Noch kein Postfach zugeordnet." }
      : failed.length
        ? { id: "accounts", label: "Konten", status: "yellow", message: `${count}, davon ${failed.join(", ")}.` }
        : { id: "accounts", label: "Konten", status: "green", message: `${count}, ${results.length === 1 ? "erreichbar" : "alle erreichbar"}.` },
  );
  checks.push({
    id: "permissions",
    label: "Rechte",
    status: "green",
    message: "Hinweis: Welche Postfächer das Dienstkonto erreicht, legt der Exchange-Admin fest, das lässt sich hier nicht prüfen. Data Town nutzt nur zugeordnete und liest nur.",
  });
  return checks;
}

async function listObjects(ctx: ConnectorContext): Promise<{ objects: DiscoveredObject[]; keepUnder: string[] }> {
  const objects: DiscoveredObject[] = [];
  const keepUnder: string[] = [];
  for (const { account, folders, error } of await scan(ctx)) {
    const root = mailboxId(account.login);
    if (!folders) {
      // Bei Netzproblemen bleibt das Bekannte stehen. Verweigert Exchange das Postfach, gilt es als verschwunden.
      if (error !== "denied") keepUnder.push(root);
      continue;
    }
    objects.push({ externalId: root, kind: "mailbox", name: account.login, metadata: { login: account.login } satisfies MailboxMeta, ownerUserId: account.userId });
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const taken = new Set<string>();
    const names = new Map<string, string>();
    /** Gelöschte Kalender liegen im Papierkorb des Postfachs. */
    const inTrash = (folder: EwsFolder) => {
      let above = byId.get(folder.parentId);
      for (let depth = 0; above && depth < 50; depth += 1) {
        if (above.special === "deleteditems") return true;
        above = byId.get(above.parentId);
      }
      return false;
    };
    /** Eltern zuerst, damit jeder Pfad auf dem eindeutigen Namen des Elternordners aufbaut. */
    const place = (folder: EwsFolder, seen: Set<string>): string => {
      const known = names.get(folder.id);
      if (known) return known;
      const parent = byId.get(folder.parentId);
      const above = parent && !seen.has(parent.id) ? place(parent, new Set([...seen, folder.id])) : account.login;
      const name = uniqueName(`${above}/${nameSegment(folder.name)}`, createHash("sha256").update(folder.id).digest("hex"), taken);
      names.set(folder.id, name);
      if (folder.content === "calendar" && !inTrash(folder)) {
        // Ohne Elternobjekt: Kalender erben nie vom Postfach, wer Mails freigibt, gibt damit keinen Kalender frei.
        objects.push({
          externalId: `${root}/${folder.id}`,
          kind: CALENDAR_KIND,
          name,
          metadata: { login: account.login, folderId: folder.id, special: null } satisfies FolderMeta,
          ownerUserId: account.userId,
        });
      }
      if (folder.content === "mail") {
        let ancestor = parent;
        for (let depth = 0; ancestor && ancestor.content !== "mail" && depth < 50; depth += 1) ancestor = byId.get(ancestor.parentId);
        objects.push({
          externalId: `${root}/${folder.id}`,
          kind: "folder",
          name,
          metadata: { login: account.login, folderId: folder.id, special: folder.special } satisfies FolderMeta,
          parentExternalId: ancestor?.content === "mail" ? `${root}/${ancestor.id}` : root,
          ownerUserId: account.userId,
        });
      }
      return name;
    };
    for (const folder of folders) place(folder, new Set([folder.id]));
  }
  return { objects, keepUnder };
}

// ---- Werkzeuge -------------------------------------------------------------------------------------------------------

const folderParam = z.string().min(1).max(500).describe('Ordner wie in exchange_list_folders, z.B. "anna@firma.de/Posteingang"');
const mailParam = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9+/=_-]{16,1000}$/, "Kennung der Mail wie bei exchange_search_mails")
  .describe("Kennung der Mail aus exchange_search_mails");
const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Datum als JJJJ-MM-TT").optional();
const wordParam = z.string().max(200).optional();

/** Nur Ordner. Ein Postfach steht nicht für seinen Posteingang, denn der kann strenger eingestuft sein. */
function folderOf(target: ToolTarget): { object: SourceObject; meta: FolderMeta } {
  const { object } = target as { object: SourceObject };
  if (object.kind !== "folder") throw new UserFacingError(`${object.name} ist ein Postfach. Bitte einen Ordner aus exchange_list_folders angeben.`);
  return { object, meta: object.metadata as FolderMeta };
}

const dateText = (value: string | null) => (value ? `${value.replace("T", " ").slice(0, 16)} UTC` : "–");
const status = (mail: EwsMail) => [mail.read ? "gelesen" : "ungelesen", ...(mail.flagged ? ["Fahne"] : [])].join(", ");
const truncate = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt, ${text.length} Zeichen insgesamt]` : text);
const kilobytes = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;

async function loadMail(ctx: ConnectorContext, object: SourceObject, meta: FolderMeta, id: string): Promise<EwsMail> {
  const mail = await getMail(ctx, meta.login, meta.folderId, id);
  if (!mail) throw new UserFacingError(`Mail in ${object.name} nicht gefunden. Wurde sie verschoben, bitte neu suchen.`);
  return mail;
}

const tools: ToolDefinition[] = [
  {
    name: "exchange_list_folders",
    actionId: "folders.list",
    title: "Exchange: Postfächer und Ordner auflisten",
    description: "Listet die Postfächer und Mail-Ordner aus Exchange, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object): ConnectorDocument => {
        const special = object.kind === "folder" ? (object.metadata as FolderMeta).special : null;
        return {
          id: `${object.kind}:${object.name}`,
          title: object.name,
          objectExternalId: object.externalId,
          text: object.kind === "mailbox" ? `Postfach ${object.name}` : [object.name, special ? `Besonderer Ordner: ${SPECIAL_FOLDERS[special]}` : ""].filter(Boolean).join("\n"),
        };
      });
    },
  },
  {
    name: "exchange_search_mails",
    actionId: "messages.search",
    title: "Exchange: Mails suchen",
    description:
      "Sucht Mails in einem freigegebenen Ordner aus Exchange, neueste zuerst. Ohne Suchfelder die neuesten Mails. Liefert Absender, Betreff, Datum und Kennung; den Inhalt liest exchange_read_mail. Unterordner werden nicht mit durchsucht.",
    objectParam: "folder",
    inputSchema: {
      folder: folderParam,
      from: wordParam.describe("Absender, Name oder Adresse"),
      to: wordParam.describe("Empfänger, Name oder Adresse"),
      subject: wordParam.describe("Wörter im Betreff"),
      text: wordParam.describe("Wörter in Betreff, Text oder Anhang"),
      since: dateParam.describe("Ab Datum (JJJJ-MM-TT, UTC)"),
      before: dateParam.describe("Vor Datum (JJJJ-MM-TT, UTC)"),
      unread: z.boolean().optional().describe("Nur ungelesene"),
      flagged: z.boolean().optional().describe("Nur mit Fahne"),
      limit: z.number().int().min(1).max(100).default(20).describe("Höchstzahl der Ergebnisse (1–100)"),
    },
    async run(ctx, input, target) {
      const { object, meta } = folderOf(target);
      const day = (value: unknown) => {
        if (!value) return undefined;
        const date = new Date(`${String(value)}T00:00:00Z`);
        if (Number.isNaN(date.getTime())) throw new UserFacingError(`Ungültiges Datum: ${String(value)}`);
        return date;
      };
      const word = (value: unknown) => (value ? String(value) : undefined);
      const query = { from: word(input.from), to: word(input.to), subject: word(input.subject), text: word(input.text), since: day(input.since), before: day(input.before), unread: Boolean(input.unread), flagged: Boolean(input.flagged) };
      const { mails, total } = await inMailbox(ctx, meta.login, () => findMails(ctx, meta.login, meta.folderId, query, Number(input.limit ?? 20)));
      return mails.map((mail, index) => ({
        id: `mail:${mail.id}`,
        title: mail.subject || "(ohne Betreff)",
        updatedAt: mail.received ?? undefined,
        objectExternalId: object.externalId,
        text: [
          `Kennung: ${mail.id}`,
          `Von: ${mail.from || "–"}`,
          `An: ${mail.to || "–"}`,
          ...(mail.cc ? [`Cc: ${mail.cc}`] : []),
          `Datum: ${dateText(mail.received)}`,
          `Betreff: ${mail.subject || "(ohne Betreff)"}`,
          `Status: ${status(mail)} · ${kilobytes(mail.size)}${mail.hasAttachments ? " · mit Anhang" : ""}`,
        ].join("\n"),
        extra: index === 0 && total > mails.length ? { truncatedFrom: total } : undefined,
      }));
    },
  },
  {
    name: "exchange_read_mail",
    actionId: "messages.read",
    title: "Exchange: Mail lesen",
    description: "Liest eine Mail (Kopf und Text) aus einem freigegebenen Ordner aus Exchange. Anhänge werden nur aufgelistet. Markiert die Mail nicht als gelesen.",
    objectParam: "folder",
    inputSchema: { folder: folderParam, mail: mailParam },
    async run(ctx, input, target) {
      const { object, meta } = folderOf(target);
      const mail = await inMailbox(ctx, meta.login, () => loadMail(ctx, object, meta, String(input.mail)));
      return [
        {
          id: `mail:${mail.id}`,
          logRef: `item:${mail.id}`,
          title: mail.subject || "(ohne Betreff)",
          updatedAt: mail.received ?? undefined,
          objectExternalId: object.externalId,
          text: truncate(
            [
              `Von: ${mail.from || "–"}`,
              `An: ${mail.to || "–"}`,
              ...(mail.cc ? [`Cc: ${mail.cc}`] : []),
              ...(mail.replyTo && mail.replyTo !== mail.from ? [`Antwort an: ${mail.replyTo}`] : []),
              `Datum: ${dateText(mail.received)}`,
              `Betreff: ${mail.subject || "(ohne Betreff)"}`,
              `Status: ${status(mail)}`,
              ...(mail.attachments.length
                ? ["Anhänge (mit exchange_read_attachment lesbar):", ...mail.attachments.map((entry, index) => `${index + 1}. ${entry.name} · ${entry.file ? entry.type : "angehängte Nachricht"} · ${kilobytes(entry.size)}`)]
                : []),
              "",
              mail.body.trim() || "(kein Text)",
            ].join("\n"),
          ),
        },
      ];
    },
  },
  {
    name: "exchange_read_attachment",
    actionId: "attachments.read",
    title: "Exchange: Anhang lesen",
    description: "Liest einen Anhang einer Mail aus Exchange. Text-Formate kommen als Text, andere nur mit Name, Typ und Größe.",
    objectParam: "folder",
    inputSchema: { folder: folderParam, mail: mailParam, attachment: z.number().int().min(1).describe("Nummer des Anhangs aus exchange_read_mail (ab 1)") },
    async run(ctx, input, target) {
      const { object, meta } = folderOf(target);
      return inMailbox(ctx, meta.login, async () => {
        const mail = await loadMail(ctx, object, meta, String(input.mail));
        const number = Number(input.attachment);
        const entry = mail.attachments[number - 1];
        if (!entry) throw new UserFacingError(`Die Mail hat keinen Anhang Nummer ${number}.`);
        if (entry.size > MAX_ATTACHMENT_BYTES) throw new UserFacingError(`Der Anhang ist zu groß (${Math.round(entry.size / 1048576)} MB).`);
        const head = `Anhang ${number}: ${entry.name} · ${entry.file ? entry.type : "angehängte Nachricht"} · ${kilobytes(entry.size)}`;
        const text =
          entry.file && isTextLike(entry.type, entry.name)
            ? `${head}\n\n${truncate(new TextDecoder("utf-8").decode(await getAttachment(ctx, meta.login, entry.id)))}`
            : `${head}\n\nDieses Format liefert data-town nicht als Text.`;
        return [{ id: `attachment:${mail.id}/${number}`, logRef: `item:${mail.id}`, title: entry.name, objectExternalId: object.externalId, text }];
      });
    },
  },
];

/** Objektarten der Mail-Aktionen. Kalender haben eigene Aktionen (calendar.ts). */
const objectKinds = ["mailbox", "folder"];

export const exchangeConnector: Connector = {
  kind: "exchange",
  label: "Exchange",
  maxAccessLevel: "read",
  actions: [
    { id: "folders.list", label: "Postfächer und Ordner auflisten", level: "read", objectKinds },
    { id: "messages.search", label: "Mails suchen", level: "read", objectKinds },
    { id: "messages.read", label: "Mail lesen", level: "read", objectKinds },
    { id: "attachments.read", label: "Anhang lesen", level: "read", excludedFromReadOnly: true, objectKinds },
    ...exchangeCalendarActions,
  ],
  tools: [...tools, ...exchangeCalendarTools],
  healthCheck,
  listObjects,

  async findAccounts(ctx, candidates) {
    const found: { userId: string; login: string }[] = [];
    for (const candidate of candidates) {
      try {
        await checkMailbox(ctx, candidate.email);
        found.push({ userId: candidate.userId, login: candidate.email });
      } catch (error) {
        if (!isMailboxDenied(error)) throw error;
      }
    }
    return found;
  },

  async verifyAccount(ctx, login) {
    if (!/^[^\s@]+@[^\s@]+$/.test(login)) throw new AccessError("Bitte die E-Mail-Adresse des Postfachs angeben.");
    try {
      await checkMailbox(ctx, login);
    } catch (error) {
      if (isMailboxDenied(error)) throw new AccessError(`Exchange kennt kein Postfach ${login}, oder das Dienstkonto darf es nicht erreichen.`);
      throw error;
    }
  },
};
