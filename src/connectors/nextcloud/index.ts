import { z } from "zod";
import { isTextLike } from "../imap/mime.js";
import {
  attributionFooter,
  CLASSIFICATION_LABELS,
  isHidden,
  MAX_TRANSFER_BYTES,
  restrictedBelow,
  STRICTNESS,
  UserFacingError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type DiscoveredObject,
  type FileTransfer,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { CALENDAR_KIND, CALENDAR_PREFIX, calendarActions, calendarCheck, calendarObjects, calendarTrashCheck, calendarTools, type CalendarMeta } from "./calendar.js";
import { cleanPath, cleanEtag, httpsCertificate, NextcloudDav, nextcloudConfig, type DavEntry, type NextcloudCapabilities } from "./dav.js";

/**
 * Nextcloud-Connector (Zugangsmuster B) mit einem Nextcloud-Konto ohne Admin-Rechte.
 * Objekte: alle Ordner, die das Konto sieht (eigene und mit ihm geteilte), mit Unterordnern als Baum (bis 3 Ebenen).
 * Neue Ordner sind ⬜, was die KI lesen darf, regelt die Einstufung (KONZEPT.md, Abschnitt 7).
 *
 * Stufen (KONZEPT.md, Abschnitt 8, „Überarbeitung“ und „Nextcloud bearbeiten“):
 * - 👁 Ordner auflisten, Dateien suchen, Datei lesen (mit Versionskennung), Datei herunterladen (kurzlebige Adresse),
 * - ✏️ Datei anlegen (nie überschreibend, „(2)“), Datei bearbeiten (Textstelle oder ganze Datei, nur mit passender
 *   Versionskennung und nur, wenn die Nextcloud Versionen führt), Datei umbenennen, Ordner anlegen, Ordner umbenennen;
 *   Hochladen über eine kurzlebige Adresse gehört zu „Datei anlegen“ (neue Datei) bzw. „Datei bearbeiten“ (ersetzen),
 * - ⚡ Datei oder Ordner verschieben (✏️ am Ziel, nie lockerer eingestuft), Datei oder Ordner löschen (nur mit
 *   Papierkorb). Geteilte Ordner anderer werden nie verschoben oder gelöscht.
 * Verschieben und Löschen eines Ordners brauchen das Recht auch für jeden bekannten Unterordner.
 * Kalender sind eigene Objekte mit eigenen Aktionen (calendar.ts).
 * Zusätzlich gilt, was die Nextcloud pro Eintrag erlaubt (W ändern, N umbenennen, V verschieben, D löschen,
 * C Datei anlegen, K Ordner anlegen).
 */
/** Objektart der Datei- und Ordner-Aktionen. Kalender stehen in calendar.ts. */
const FOLDER = ["folder"];
const MAX_DEPTH = 3;
const MAX_OBJECTS = 2000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 100_000;
const CERT_WARN_DAYS = 14;

interface FolderMeta {
  path: string;
  fileId: string | null;
  permissions: string;
  /** Es gibt einen öffentlichen Link auf den Ordner, soweit das angebundene Konto ihn sehen darf. */
  publicLink: boolean;
  [key: string]: unknown;
}

/** S = mit dem Konto geteilt, M = eingebunden (Gruppenordner, externer Speicher). */
const isShared = (entry: DavEntry) => /[SM]/.test(entry.permissions);
/** C = darf im Ordner Dateien anlegen. */
const canCreate = (permissions: string) => /C/.test(permissions);
/** Erlaubt die Nextcloud diese Änderung? Ohne Angabe (leere Rechte) entscheidet die Nextcloud beim Schreiben selbst. */
const nextcloudAllows = (entry: DavEntry, letter: string) => entry.permissions === "" || entry.permissions.includes(letter);

/** Kennung fürs Log. In der Nextcloud öffnet https://‹adresse›/f/‹Nummer› den Eintrag. */
const logRef = (entry: Pick<DavEntry, "fileId"> | null) => (entry?.fileId ? { logRef: `fileid:${entry.fileId}` } : {});

/** Kennung eines gerade angelegten Eintrags. Er ist schon gespeichert, ein Fehler hier darf den Vorgang nicht scheitern lassen. */
async function createdRef(dav: NextcloudDav, path: string): Promise<{ logRef?: string }> {
  return logRef(await dav.stat(path).catch(() => null));
}

function objectPath(object: SourceObject): string {
  return (object.metadata as FolderMeta).path ?? object.name;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function truncate(text: string): string {
  return text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt, ${text.length} Zeichen insgesamt. Ganz ersetzen lässt sich diese Datei nicht, nur einzelne Textstellen.]`
    : text;
}

function single(target: ToolTarget): SourceObject {
  if (!("object" in target)) throw new Error("Werkzeug erwartet einen Ordner.");
  return target.object;
}

// ---- Zustand und Struktur ---------------------------------------------------------------------------------------

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  const config = nextcloudConfig(ctx);
  const dav = new NextcloudDav(ctx);
  const checks: HealthCheck[] = [];
  try {
    const status = await dav.status();
    if (!status.installed || status.maintenance) {
      checks.push({ id: "access", label: "Erreichbar", status: "red", message: status.maintenance ? "Nextcloud ist im Wartungsmodus." : "Nextcloud ist nicht eingerichtet." });
      return checks;
    }
    checks.push({ id: "reach", label: "Erreichbar", status: "green", message: `Nextcloud ${status.version ?? ""} antwortet.`.replace("  ", " ") });
  } catch (error) {
    checks.push({ id: "access", label: "Erreichbar", status: "red", message: error instanceof Error ? error.message : String(error) });
    return checks;
  }

  if (config.url.startsWith("https:")) {
    const cert = await httpsCertificate(config.url);
    if (!("validTo" in cert)) checks.push({ id: "certificate", label: "Zertifikat", status: "red", message: cert.error });
    else {
      const days = Math.floor((cert.validTo.getTime() - Date.now()) / 86_400_000);
      const until = cert.validTo.toISOString().slice(0, 10);
      checks.push(
        days < 0
          ? { id: "certificate", label: "Zertifikat", status: "red", message: `Abgelaufen am ${until}.` }
          : !cert.authorized
            ? { id: "certificate", label: "Zertifikat", status: "red", message: `Nicht vertrauenswürdig (${cert.error ?? "unbekannt"}).` }
            : days < CERT_WARN_DAYS
              ? { id: "certificate", label: "Zertifikat", status: "yellow", message: `Läuft in ${days} Tagen ab (${until}).` }
              : { id: "certificate", label: "Zertifikat", status: "green", message: `Gültig bis ${until}.` },
      );
    }
  } else {
    checks.push({ id: "certificate", label: "Verschlüsselung", status: "yellow", message: "Unverschlüsselt (http). Nur für Testumgebungen gedacht." });
  }

  let user: Awaited<ReturnType<NextcloudDav["currentUser"]>>;
  try {
    user = await dav.currentUser();
    checks.push({ id: "access", label: "Zugang", status: "green", message: `Angemeldet als ${user.id}.` });
  } catch (error) {
    checks.push({ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) });
    return checks;
  }
  if (user.groups.includes("admin")) {
    checks.push({ id: "admin", label: "Nextcloud-Konto", status: "red", message: "Mehr Rechte als vorgesehen: Das Konto ist Nextcloud-Admin." });
  } else {
    checks.push({ id: "admin", label: "Nextcloud-Konto", status: "green", message: "Kein Admin." });
  }

  // Schreibrechte prüft Nextcloud nicht: In eigenen Ordnern darf das Konto immer schreiben, „Nur lesen“ setzt data-town durch.
  const root = await dav.list("");
  const folders = root.children.filter((entry) => entry.isDir);
  const shared = folders.filter(isShared).length;
  checks.push(
    folders.length
      ? { id: "folders", label: "Ordner", status: "green", message: `${folders.length} Ordner auf oberster Ebene (${folders.length - shared} eigene, ${shared} geteilt).` }
      : { id: "folders", label: "Ordner", status: "yellow", message: "Das Konto hat noch keine Ordner, weder eigene noch geteilte." },
  );

  checks.push(await calendarCheck(dav), await calendarTrashCheck(ctx, dav));
  checks.push(...(await capabilityChecks(ctx, dav)));
  checks.push({ id: "expiry", label: "Ablauf", status: "green", message: "Das App-Passwort läuft nicht ab." });
  return checks;
}

/**
 * Versionen und Papierkorb (KONZEPT.md, Abschnitt 8, „Nextcloud bearbeiten“): Ohne Versionen ist „Datei bearbeiten“
 * nicht möglich, ohne Papierkorb „löschen“. Gelb nur, wenn „Global“ die Stufe überhaupt hergibt.
 */
async function capabilityChecks(ctx: ConnectorContext, dav: NextcloudDav): Promise<HealthCheck[]> {
  let caps: NextcloudCapabilities;
  try {
    caps = await dav.capabilities();
  } catch (error) {
    const message = `Nicht lesbar, ob Versionen und Papierkorb aktiv sind (${error instanceof Error ? error.message : String(error)}).`;
    return [
      { id: "versions", label: "Versionen", status: ctx.source.accessLevel === "read" ? "green" : "yellow", message, disables: ["files.edit"], reason: "unklar, ob die Nextcloud Versionen führt" },
      { id: "trash", label: "Papierkorb", status: ctx.source.accessLevel === "execute" ? "yellow" : "green", message, disables: ["files.delete"], reason: "unklar, ob die Nextcloud einen Papierkorb hat" },
    ];
  }
  return [
    caps.versioning
      ? {
          id: "versions",
          label: "Versionen",
          status: "green",
          message: "Aktiv: Jede Änderung lässt sich in der Nextcloud rückgängig machen. Alte Versionen dünnt die Nextcloud nach ihren eigenen Regeln aus.",
        }
      : {
          id: "versions",
          label: "Versionen",
          status: ctx.source.accessLevel === "read" ? "green" : "yellow",
          message: "In der Nextcloud sind Versionen aus. „Datei bearbeiten“ ist deshalb nicht möglich, neue Dateien anlegen geht.",
          disables: ["files.edit"],
          reason: "In der Nextcloud sind Versionen aus",
        },
    caps.undelete
      ? { id: "trash", label: "Papierkorb", status: "green", message: "Aktiv: Gelöschtes landet im Papierkorb der Nextcloud." }
      : {
          id: "trash",
          label: "Papierkorb",
          status: ctx.source.accessLevel === "execute" ? "yellow" : "green",
          message: "In der Nextcloud ist der Papierkorb aus. „Löschen“ ist deshalb nicht möglich.",
          disables: ["files.delete"],
          reason: "In der Nextcloud ist der Papierkorb aus",
        },
  ];
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[] | { objects: DiscoveredObject[]; keepUnder: string[] }> {
  const dav = new NextcloudDav(ctx);
  const objects: DiscoveredObject[] = [];
  const root = await dav.list("", { shareTypes: true });
  const queue: { entry: DavEntry; parent: string | null; depth: number }[] = root.children
    .filter((entry) => entry.isDir)
    .map((entry) => ({ entry, parent: null, depth: 1 }));
  while (queue.length && objects.length < MAX_OBJECTS) {
    const { entry, parent, depth } = queue.shift()!;
    const externalId = entry.fileId ? `fileid:${entry.fileId}` : `path:${entry.path}`;
    objects.push({
      externalId,
      kind: "folder",
      name: entry.path,
      metadata: { path: entry.path, fileId: entry.fileId, permissions: entry.permissions, publicLink: entry.publicLink } satisfies FolderMeta,
      ...(parent ? { parentExternalId: parent } : {}),
    });
    if (depth >= MAX_DEPTH) continue;
    const { children } = await dav.list(entry.path, { shareTypes: true });
    for (const next of children) if (next.isDir) queue.push({ entry: next, parent: externalId, depth: depth + 1 });
  }
  try {
    return [...objects, ...calendarObjects(await dav.calendars())];
  } catch (error) {
    // Ordner laufen weiter, kein Kalender gilt deshalb als verschwunden. Den Grund zeigt der Zustand.
    ctx.logger.warn({ err: error }, "Kalender nicht lesbar");
    return { objects, keepUnder: [CALENDAR_PREFIX] };
  }
}

// ---- Werkzeuge ---------------------------------------------------------------------------------------------------

const pathParam = z.string().min(1).max(1000).describe('Pfad wie in nextcloud_list_folders, z.B. "Vertrieb/Angebote" oder "Vertrieb/Angebote/2026.pdf"');

function entryLine(entry: DavEntry): string {
  return entry.isDir
    ? `📁 ${entry.path}/`
    : `📄 ${entry.path} · ${size(entry.size)}${entry.modified ? ` · geändert ${new Date(entry.modified).toISOString().slice(0, 10)}` : ""}`;
}

/** Das tiefste der gegebenen Objekte, unter dem der Pfad liegt. Beide Pfade kommen von der Nextcloud: genau verglichen. */
function ownerObject(objects: SourceObject[], path: string): SourceObject | undefined {
  return objects
    .filter((object) => path === objectPath(object) || path.startsWith(`${objectPath(object)}/`))
    .sort((a, b) => objectPath(b).length - objectPath(a).length)[0];
}

const readTools: ToolDefinition[] = [
  {
    name: "nextcloud_list_folders",
    actionId: "folders.list",
    title: "Nextcloud: Ordner auflisten",
    description: "Listet die Nextcloud-Ordner, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => ({
        id: `folder:${object.name}`,
        title: object.name,
        objectExternalId: object.externalId,
        text: `${object.name}/`,
      }));
    },
  },
  {
    name: "nextcloud_list_files",
    actionId: "files.list",
    title: "Nextcloud: Dateien auflisten",
    description: "Listet Dateien und Unterordner in einem freigegebenen Nextcloud-Ordner.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam },
    async run(ctx, input, target) {
      const object = single(target);
      const path = cleanPath(String(input.path));
      if (isHidden(ctx, path)) throw new UserFacingError(`Nicht gefunden: ${path}`);
      const { self, children } = await new NextcloudDav(ctx).list(path);
      if (!self.isDir) throw new UserFacingError(`${path} ist eine Datei. Zum Lesen nextcloud_read_file verwenden.`);
      const visible = children.filter((entry) => !isHidden(ctx, entry.path));
      visible.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, "de"));
      const max = ctx.maxRecords ?? 100;
      const shown = visible.slice(0, max);
      return [
        {
          id: `dir:${path}`,
          ...logRef(self),
          title: path,
          objectExternalId: object.externalId,
          text: shown.length ? shown.map(entryLine).join("\n") : "(leer)",
          ...(visible.length > shown.length ? { extra: { truncatedFrom: visible.length } } : {}),
        },
      ];
    },
  },
  {
    name: "nextcloud_search",
    actionId: "files.search",
    title: "Nextcloud: Dateien suchen",
    description: "Sucht Dateien und Ordner nach dem Namen in allen freigegebenen Nextcloud-Ordnern.",
    inputSchema: {
      query: z.string().min(2).max(200).describe("Teil des Datei- oder Ordnernamens"),
      limit: z.number().int().min(1).max(100).default(30).describe("Höchstzahl der Ergebnisse (1–100)"),
    },
    async run(ctx, input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      // Gesucht wird unter den obersten freigegebenen Objekten; was darunter verborgen ist, fällt weg.
      const roots = objects.filter((object) => !objects.some((other) => other !== object && ownerObject([other], objectPath(object)) && objectPath(other).length < objectPath(object).length));
      const limit = Number(input.limit ?? 30);
      const dav = new NextcloudDav(ctx);
      const documents: ConnectorDocument[] = [];
      for (const root of roots) {
        if (documents.length >= limit) break;
        for (const entry of await dav.search(objectPath(root), String(input.query), limit)) {
          if (documents.length >= limit) break;
          if (isHidden(ctx, entry.path)) continue;
          const owner = ownerObject(objects, entry.path);
          if (!owner) continue;
          documents.push({ id: `file:${entry.path}`, title: entry.name, objectExternalId: owner.externalId, updatedAt: entry.modified ?? undefined, text: entryLine(entry) });
        }
      }
      return documents;
    },
  },
  {
    name: "nextcloud_read_file",
    actionId: "files.read",
    title: "Nextcloud: Datei lesen",
    description: "Liest eine Datei aus einem freigegebenen Nextcloud-Ordner. Text-Formate kommen als Text, andere nur mit Name, Typ und Größe.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam },
    async run(ctx, input, target) {
      const object = single(target);
      const path = cleanPath(String(input.path));
      if (isHidden(ctx, path)) throw new UserFacingError(`Nicht gefunden: ${path}`);
      const dav = new NextcloudDav(ctx);
      const entry = await dav.stat(path);
      if (!entry) throw new UserFacingError(`Nicht gefunden: ${path}`);
      if (entry.isDir) throw new UserFacingError(`${path} ist ein Ordner. Zum Auflisten nextcloud_list_files verwenden.`);
      const type = entry.contentType ?? "application/octet-stream";
      const head = `${entry.path} · ${type} · ${size(entry.size)}${entry.modified ? ` · geändert ${new Date(entry.modified).toISOString().slice(0, 10)}` : ""}`;
      if (!isTextLike(type, entry.name)) {
        return [{ id: `file:${entry.path}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: `${head}\n\nDieses Format liefert data-town nicht als Text. Eine Kopie gibt es über nextcloud_download_link.` }];
      }
      const { bytes, etag } = await dav.read(path, MAX_READ_BYTES);
      const version = etag ?? entry.etag;
      return [
        {
          id: `file:${entry.path}`,
          ...logRef(entry),
          title: entry.name,
          objectExternalId: object.externalId,
          updatedAt: entry.modified ?? undefined,
          text: `${head}${version ? `\nVersion: ${version} (zum Bearbeiten angeben)` : ""}\n\n${truncate(new TextDecoder("utf-8").decode(bytes))}`,
        },
      ];
    },
  },
];

const TEXT_TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  html: "text/html; charset=utf-8",
  xml: "application/xml; charset=utf-8",
};

const writeTools: ToolDefinition[] = [
  {
    name: "nextcloud_write_file",
    actionId: "files.create",
    title: "Nextcloud: Datei anlegen",
    description:
      "Legt eine neue Textdatei in einem Nextcloud-Ordner an, in dem Schreiben freigegeben ist. Überschreibt nie: Gibt es den Namen schon, bekommt die Datei „(2)“.",
    objectParam: "folder",
    objectMatch: "path",
    inputSchema: {
      folder: z.string().min(1).max(1000).describe('Vorhandener Ordner, z.B. "Vertrieb/Angebote" (wie in nextcloud_list_folders)'),
      name: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[^\\/:*?"<>|]+\.(md|txt|csv|json|html|xml)$/i, "Dateiname ohne Ordner, mit Endung .md, .txt, .csv, .json, .html oder .xml")
        .describe('Dateiname, z.B. "Zusammenfassung Angebot.md"'),
      content: z.string().min(1).max(1_000_000).describe("Inhalt der Datei (Text)"),
    },
    async run(ctx, input, target) {
      single(target);
      const folder = cleanPath(String(input.folder));
      if (isHidden(ctx, folder)) throw new UserFacingError(`Nicht gefunden: ${folder}`);
      const dav = new NextcloudDav(ctx);
      const entry = await dav.stat(folder);
      if (!entry || !entry.isDir) throw new UserFacingError(`Ordner nicht gefunden: ${folder}`);
      if (entry.permissions !== "" && !canCreate(entry.permissions)) throw new UserFacingError(`In ${folder} darf das Nextcloud-Konto keine Dateien anlegen.`);
      const name = String(input.name).trim();
      const dot = name.lastIndexOf(".");
      const stem = name.slice(0, dot);
      const extension = name.slice(dot + 1).toLowerCase();
      let content = String(input.content);
      // Bei Text und Markdown steht wie bei GitHub dabei, für wen es erstellt wurde.
      if (extension === "md" || extension === "txt") content = `${content.replace(/\s+$/, "")}\n\n---\n${attributionFooter(ctx)}\n`;
      const bytes = new TextEncoder().encode(content);
      for (let attempt = 1; attempt <= 50; attempt += 1) {
        const fileName = attempt === 1 ? name : `${stem} (${attempt}).${extension}`;
        const path = `${folder}/${fileName}`;
        if (await dav.create(path, bytes, TEXT_TYPES[extension] ?? "text/plain; charset=utf-8")) {
          return [{ id: `file:${path}`, ...(await createdRef(dav, path)), title: fileName, text: `Gespeichert in ${path} (${size(bytes.byteLength)}).` }];
        }
      }
      throw new UserFacingError("Zu viele Dateien mit diesem Namen. Bitte einen anderen Namen wählen.");
    },
  },
];

/** Ist der Eintrag der Anfang einer Freigabe, die jemand anderes mit dem Konto geteilt hat? Darunter ist er es nicht. */
async function isShareRoot(dav: NextcloudDav, entry: DavEntry): Promise<boolean> {
  if (!isShared(entry)) return false;
  const parent = parentOf(entry.path);
  if (!parent) return true;
  const above = await dav.stat(parent);
  return !above || !isShared(above);
}

function parentOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

const nameParam = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\\/:*?"<>|]+$/, "Nur ein Name, ohne Ordner und ohne die Zeichen \\ / : * ? \" < > |")
  .refine((value) => value.trim() !== "." && value.trim() !== "..", "Ungültiger Name.");

/** Eintrag zu einem Pfad, den die Person sehen darf, sonst „Nicht gefunden“ (🔴 bleibt unsichtbar). */
async function visibleEntry(ctx: ConnectorContext, dav: NextcloudDav, raw: unknown): Promise<DavEntry> {
  const path = cleanPath(String(raw));
  if (!path || isHidden(ctx, path)) throw new UserFacingError(`Nicht gefunden: ${path || "/"}`);
  const entry = await dav.stat(path);
  if (!entry) throw new UserFacingError(`Nicht gefunden: ${path}`);
  return entry;
}

/** Text einer Datei zum Bearbeiten: nur Text-Formate, nur mit passender Versionskennung. */
async function editableText(ctx: ConnectorContext, dav: NextcloudDav, raw: unknown, version: unknown): Promise<{ entry: DavEntry; text: string; etag: string }> {
  const entry = await visibleEntry(ctx, dav, raw);
  if (entry.isDir) throw new UserFacingError(`${entry.path} ist ein Ordner.`);
  if (!isTextLike(entry.contentType ?? "application/octet-stream", entry.name)) {
    throw new UserFacingError(`${entry.path} ist keine Textdatei. Bearbeiten geht nur bei Text-Formaten wie .md, .txt oder .csv.`);
  }
  if (!nextcloudAllows(entry, "W")) throw new UserFacingError(`Die Nextcloud erlaubt nicht, ${entry.path} zu ändern.`);
  const caps = await dav.capabilities();
  if (!caps.versioning) throw new UserFacingError("In der Nextcloud sind Versionen aus. Bearbeiten ist deshalb nicht möglich.");
  const expected = cleanEtag(String(version));
  const { bytes, etag } = await dav.read(entry.path, MAX_READ_BYTES);
  const current = etag ?? entry.etag;
  if (!expected || !current || current !== expected) {
    throw new UserFacingError(`${entry.path} wurde inzwischen geändert. Bitte die Datei neu lesen und mit der neuen Version erneut versuchen.`);
  }
  return { entry, text: new TextDecoder("utf-8").decode(bytes), etag: current };
}

/** Schreibt den neuen Text (nur bei unveränderter Version) und gibt der neuen Version ein Label. */
async function saveText(ctx: ConnectorContext, dav: NextcloudDav, entry: DavEntry, etag: string, text: string): Promise<string> {
  const extension = entry.name.includes(".") ? entry.name.slice(entry.name.lastIndexOf(".") + 1).toLowerCase() : "";
  const type = entry.contentType ?? TEXT_TYPES[extension] ?? "text/plain; charset=utf-8";
  return saveBytes(ctx, dav, entry, etag, new TextEncoder().encode(text), type);
}

/** Schreibt neue Bytes (nur bei unveränderter Version) und gibt der neuen Version ein Label. */
async function saveBytes(ctx: ConnectorContext, dav: NextcloudDav, entry: DavEntry, etag: string, bytes: Uint8Array, type: string): Promise<string> {
  const reported = await dav.replace(entry.path, bytes, type, etag);
  const after = await dav.stat(entry.path);
  const next = reported ?? after?.etag ?? null;
  let labelled = false;
  if (after?.fileId && after.modified && ctx.actor) {
    try {
      labelled = await dav.labelVersion(after.fileId, after.modified, `Data Town für ${ctx.actor.label} · MCP ${ctx.actor.mcp}`);
    } catch (error) {
      ctx.logger.warn({ err: error }, "Label der Version nicht gesetzt");
    }
  }
  return `Gespeichert: ${entry.path} (${size(bytes.byteLength)}).${next ? ` Neue Version: ${next}.` : ""}${labelled ? " Die Version trägt in der Nextcloud ein Label mit Person und MCP." : ""}`;
}

const versionParam = z.string().min(1).max(200).describe("Version aus nextcloud_read_file (Zeile „Version: …“)");

const editTools: ToolDefinition[] = [
  {
    name: "nextcloud_edit_file",
    actionId: "files.edit",
    title: "Nextcloud: Textstelle ersetzen",
    description:
      "Ersetzt in einer Textdatei genau eine Textstelle. Der alte Text muss genau einmal vorkommen. Braucht die Version aus nextcloud_read_file; hat sich die Datei inzwischen geändert, wird abgelehnt.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: {
      path: pathParam,
      version: versionParam,
      old_text: z.string().min(1).max(100_000).describe("Bisheriger Text, genau so, wie er in der Datei steht"),
      new_text: z.string().max(1_000_000).describe("Neuer Text an seiner Stelle (leer = Stelle löschen)"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const { entry, text, etag } = await editableText(ctx, dav, input.path, input.version);
      const old = String(input.old_text);
      const count = text.split(old).length - 1;
      if (count === 0) throw new UserFacingError("Der alte Text kommt in der Datei nicht vor. Bitte genau so angeben, wie er in der Datei steht.");
      if (count > 1) throw new UserFacingError(`Der alte Text kommt ${count}-mal vor. Bitte mehr umgebenden Text angeben, damit die Stelle eindeutig ist.`);
      const next = text.replace(old, () => String(input.new_text));
      return [{ id: `file:${entry.path}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: await saveText(ctx, dav, entry, etag, next) }];
    },
  },
  {
    name: "nextcloud_replace_file",
    actionId: "files.edit",
    title: "Nextcloud: ganze Datei ersetzen",
    description:
      "Ersetzt den ganzen Inhalt einer Textdatei. Nur für Dateien, die nextcloud_read_file vollständig geliefert hat (nicht gekürzt). Braucht die Version aus nextcloud_read_file.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: {
      path: pathParam,
      version: versionParam,
      content: z.string().max(1_000_000).describe("Neuer vollständiger Inhalt der Datei"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const { entry, text, etag } = await editableText(ctx, dav, input.path, input.version);
      if (text.length > MAX_TEXT) {
        throw new UserFacingError(`${entry.path} ist zu lang, um sie ganz zu ersetzen (beim Lesen gekürzt). Bitte mit nextcloud_edit_file einzelne Textstellen ändern.`);
      }
      return [{ id: `file:${entry.path}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: await saveText(ctx, dav, entry, etag, String(input.content)) }];
    },
  },
  {
    name: "nextcloud_rename_file",
    actionId: "files.rename",
    title: "Nextcloud: Datei umbenennen",
    description: "Gibt einer Datei einen neuen Namen im selben Ordner. Gibt es den Namen schon, wird abgelehnt.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam, new_name: nameParam.describe('Neuer Dateiname ohne Ordner, z.B. "Angebot final.md"') },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const entry = await visibleEntry(ctx, dav, input.path);
      if (entry.isDir) throw new UserFacingError(`${entry.path} ist ein Ordner. Dafür nextcloud_rename_folder verwenden.`);
      return [{ id: `file:${entry.path}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: await rename(ctx, dav, entry, String(input.new_name)) }];
    },
  },
  {
    name: "nextcloud_create_folder",
    actionId: "folders.create",
    title: "Nextcloud: Ordner anlegen",
    description: "Legt einen neuen Unterordner in einem Ordner an, in dem Schreiben freigegeben ist.",
    objectParam: "folder",
    objectMatch: "path",
    inputSchema: {
      folder: z.string().min(1).max(1000).describe('Vorhandener Ordner, z.B. "Vertrieb/Angebote"'),
      name: nameParam.describe('Name des neuen Ordners, z.B. "2027"'),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const parent = await visibleEntry(ctx, dav, input.folder);
      if (!parent.isDir) throw new UserFacingError(`Ordner nicht gefunden: ${parent.path}`);
      if (!nextcloudAllows(parent, "K")) throw new UserFacingError(`In ${parent.path} darf das Nextcloud-Konto keine Ordner anlegen.`);
      const path = `${parent.path}/${String(input.name).trim()}`;
      if (!(await dav.mkcol(path))) throw new UserFacingError(`${path} gibt es schon.`);
      return [{ id: `dir:${path}`, ...(await createdRef(dav, path)), title: String(input.name).trim(), objectExternalId: object.externalId, text: `Ordner angelegt: ${path}/` }];
    },
  },
  {
    name: "nextcloud_rename_folder",
    actionId: "folders.rename",
    title: "Nextcloud: Ordner umbenennen",
    description: "Gibt einem Ordner einen neuen Namen. Rechte und Einstufung in Data Town bleiben erhalten.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam, new_name: nameParam.describe('Neuer Ordnername, z.B. "Angebote 2026"') },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const entry = await visibleEntry(ctx, dav, input.path);
      if (!entry.isDir) throw new UserFacingError(`${entry.path} ist eine Datei. Dafür nextcloud_rename_file verwenden.`);
      return [{ id: `dir:${entry.path}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: await rename(ctx, dav, entry, String(input.new_name)) }];
    },
  },
];

async function rename(ctx: ConnectorContext, dav: NextcloudDav, entry: DavEntry, rawName: string): Promise<string> {
  const name = rawName.trim();
  if (name === entry.name) throw new UserFacingError("Der neue Name ist derselbe wie der alte.");
  if (!nextcloudAllows(entry, "N")) throw new UserFacingError(`Die Nextcloud erlaubt nicht, ${entry.path} umzubenennen.`);
  const parent = parentOf(entry.path);
  const to = parent ? `${parent}/${name}` : name;
  await dav.move(entry.path, to);
  if (entry.isDir) await ctx.structureChanged?.({ kind: "rename", from: entry.path, to });
  return `Umbenannt: ${entry.path} → ${to}`;
}

/** Verschieben und Löschen treffen den ganzen Ordner. Die Meldung verrät nicht, was darin verborgen ist. */
function checkBelow(ctx: ConnectorContext, entry: DavEntry, verb: string): void {
  if (entry.isDir && restrictedBelow(ctx, entry.path)) {
    throw new UserFacingError(`${entry.path} lässt sich nicht ${verb}: Für einen Teil des Inhalts fehlt das Recht.`);
  }
}

const executeTools: ToolDefinition[] = [
  {
    name: "nextcloud_move",
    actionId: "files.move",
    title: "Nextcloud: Datei oder Ordner verschieben",
    description:
      "Verschiebt eine Datei oder einen Ordner in einen anderen Ordner. Nur in gleich oder strenger eingestufte Ordner, am Ziel wird nichts überschrieben. Mit anderen geteilte Ordner werden nie verschoben.",
    objectParam: "path",
    objectMatch: "path",
    alsoRequires: [{ param: "to_folder", level: "draft" }],
    inputSchema: {
      path: pathParam,
      to_folder: z.string().min(1).max(1000).describe('Zielordner, z.B. "Vertrieb/Archiv"'),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const destination = "object" in target ? target.extra?.to_folder : undefined;
      if (!destination) throw new UserFacingError("Zielordner nicht gefunden.");
      const dav = new NextcloudDav(ctx);
      const entry = await visibleEntry(ctx, dav, input.path);
      if (await isShareRoot(dav, entry)) throw new UserFacingError(`${entry.path} wurde mit dem Konto geteilt und wird nie verschoben.`);
      if (!nextcloudAllows(entry, "V")) throw new UserFacingError(`Die Nextcloud erlaubt nicht, ${entry.path} zu verschieben.`);
      checkBelow(ctx, entry, "verschieben");
      const folder = await visibleEntry(ctx, dav, input.to_folder);
      if (!folder.isDir) throw new UserFacingError(`Zielordner nicht gefunden: ${folder.path}`);
      if (folder.path === parentOf(entry.path)) throw new UserFacingError(`${entry.path} liegt schon in ${folder.path}.`);
      if (entry.isDir && (folder.path === entry.path || folder.path.startsWith(`${entry.path}/`))) {
        throw new UserFacingError("Ein Ordner lässt sich nicht in sich selbst verschieben.");
      }
      if (!nextcloudAllows(folder, entry.isDir ? "K" : "C")) throw new UserFacingError(`In ${folder.path} darf das Nextcloud-Konto nichts anlegen.`);
      // Nie lockerer (KONZEPT.md, Abschnitt 8, „Nextcloud bearbeiten“): 🟢 → ⚪ → 🟡, nur gleich oder strenger.
      if (STRICTNESS[destination.classification] < STRICTNESS[object.classification]) {
        throw new UserFacingError(
          `${folder.path} ist lockerer eingestuft (${CLASSIFICATION_LABELS[destination.classification]}) als ${entry.path} (${CLASSIFICATION_LABELS[object.classification]}). Verschoben wird nur in gleich oder strenger eingestufte Ordner.`,
        );
      }
      const to = `${folder.path}/${entry.name}`;
      await dav.move(entry.path, to);
      if (entry.isDir) await ctx.structureChanged?.({ kind: "move", from: entry.path, to });
      return [{ id: `${entry.isDir ? "dir" : "file"}:${to}`, ...logRef(entry), title: entry.name, objectExternalId: object.externalId, text: `Verschoben: ${entry.path} → ${to}` }];
    },
  },
  {
    name: "nextcloud_delete",
    actionId: "files.delete",
    title: "Nextcloud: Datei oder Ordner löschen",
    description: "Löscht eine Datei oder einen Ordner in den Papierkorb der Nextcloud (nie endgültig). Mit anderen geteilte Ordner werden nie gelöscht.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const entry = await visibleEntry(ctx, dav, input.path);
      if (await isShareRoot(dav, entry)) throw new UserFacingError(`${entry.path} wurde mit dem Konto geteilt und wird nie gelöscht.`);
      if (!nextcloudAllows(entry, "D")) throw new UserFacingError(`Die Nextcloud erlaubt nicht, ${entry.path} zu löschen.`);
      checkBelow(ctx, entry, "löschen");
      if (!(await dav.capabilities()).undelete) throw new UserFacingError("In der Nextcloud ist der Papierkorb aus. Löschen ist deshalb nicht möglich.");
      await dav.delete(entry.path);
      if (entry.isDir) await ctx.structureChanged?.({ kind: "delete", path: entry.path });
      return [
        {
          id: `${entry.isDir ? "dir" : "file"}:${entry.path}`,
          ...logRef(entry),
          title: entry.name,
          objectExternalId: object.externalId,
          text: `In den Papierkorb der Nextcloud verschoben: ${entry.path}${entry.isDir ? "/" : ""}`,
        },
      ];
    },
  },
];

// ---- Herunter- und Hochladen über kurzlebige Adressen ----------------------------------------------------------

const MB = `${MAX_TRANSFER_BYTES / 1048576} MB`;

/** Eine Datei, die die Person sehen darf und die nicht zu groß ist. */
async function visibleFile(ctx: ConnectorContext, dav: NextcloudDav, raw: unknown): Promise<DavEntry> {
  const entry = await visibleEntry(ctx, dav, raw);
  if (entry.isDir) throw new UserFacingError(`${entry.path} ist ein Ordner.`);
  if (entry.size > MAX_TRANSFER_BYTES) throw new UserFacingError(`${entry.path} ist zu groß (höchstens ${MB}).`);
  return entry;
}

/** Ein Ordner, in dem das Nextcloud-Konto Dateien anlegen darf. */
async function creatableFolder(ctx: ConnectorContext, dav: NextcloudDav, raw: unknown): Promise<DavEntry> {
  const folder = await visibleEntry(ctx, dav, raw);
  if (!folder.isDir) throw new UserFacingError(`Ordner nicht gefunden: ${folder.path}`);
  if (!nextcloudAllows(folder, "C")) throw new UserFacingError(`In ${folder.path} darf das Nextcloud-Konto keine Dateien anlegen.`);
  return folder;
}

/** Eine Datei, die ersetzt werden darf: Nextcloud erlaubt Ändern, Versionen sind an, die Version passt. */
async function replaceableFile(ctx: ConnectorContext, dav: NextcloudDav, raw: unknown, version: unknown): Promise<DavEntry> {
  const entry = await visibleEntry(ctx, dav, raw);
  if (entry.isDir) throw new UserFacingError(`${entry.path} ist ein Ordner.`);
  if (!nextcloudAllows(entry, "W")) throw new UserFacingError(`Die Nextcloud erlaubt nicht, ${entry.path} zu ändern.`);
  if (!(await dav.capabilities()).versioning) throw new UserFacingError("In der Nextcloud sind Versionen aus. Ersetzen ist deshalb nicht möglich.");
  const expected = cleanEtag(String(version ?? ""));
  if (!expected || !entry.etag || entry.etag !== expected) {
    throw new UserFacingError(`${entry.path} wurde inzwischen geändert. Bitte die Version neu lesen (nextcloud_read_file) und erneut versuchen.`);
  }
  return entry;
}

function issue(ctx: ConnectorContext) {
  if (!ctx.issueTransfer) throw new Error("Adressen lassen sich nur in einem Werkzeug-Aufruf ausstellen.");
  return ctx.issueTransfer;
}

const minutes = (expiresAt: Date) => Math.round((expiresAt.getTime() - Date.now()) / 60_000);

const transferTools: ToolDefinition[] = [
  {
    name: "nextcloud_download_link",
    actionId: "files.download",
    title: "Nextcloud: Datei herunterladen",
    description:
      "Gibt eine kurzlebige Adresse, unter der sich eine Kopie der Datei unverändert herunterladen lässt (z.B. Word, Excel, PowerPoint, PDF), etwa mit curl in einer Sandbox. Die Adresse gilt 5 Minuten und nur einmal.",
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const entry = await visibleFile(ctx, dav, input.path);
      const { url, expiresAt } = await issue(ctx)({ kind: "download", path: entry.path });
      return [
        {
          id: `file:${entry.path}`,
          ...logRef(entry),
          title: entry.name,
          objectExternalId: object.externalId,
          text: [
            `${entry.path} · ${entry.contentType ?? "unbekannter Typ"} · ${size(entry.size)}${entry.etag ? ` · Version: ${entry.etag}` : ""}`,
            `Download-Adresse (gilt ${minutes(expiresAt)} Minuten, nur einmal): ${url}`,
            `Beispiel: curl -fsS -o '${entry.name.replace(/'/g, "")}' '${url}'`,
          ].join("\n"),
        },
      ];
    },
  },
  {
    name: "nextcloud_upload_new_link",
    actionId: "files.create",
    title: "Nextcloud: neue Datei hochladen",
    description:
      `Gibt eine kurzlebige Adresse, um eine neue Datei beliebigen Typs in einen Ordner hochzuladen (HTTP PUT, höchstens ${MB}). Überschreibt nie: Gibt es den Namen schon, bekommt die Datei „(2)“. Die Adresse gilt 15 Minuten und nur einmal.`,
    objectParam: "folder",
    objectMatch: "path",
    inputSchema: {
      folder: z.string().min(1).max(1000).describe('Vorhandener Ordner, z.B. "Vertrieb/Angebote"'),
      name: nameParam.describe('Dateiname ohne Ordner, z.B. "Angebot 2027.docx"'),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const folder = await creatableFolder(ctx, dav, input.folder);
      const name = String(input.name).trim();
      const { url, expiresAt } = await issue(ctx)({ kind: "upload", path: folder.path, fileName: name });
      return [
        {
          id: `upload:${folder.path}/${name}`,
          title: name,
          objectExternalId: object.externalId,
          text: [
            `Upload-Adresse für eine neue Datei ${folder.path}/${name} (gilt ${minutes(expiresAt)} Minuten, nur einmal): ${url}`,
            `Beispiel: curl -fsS -X PUT -H 'content-type: application/octet-stream' --data-binary @'${name.replace(/'/g, "")}' '${url}'`,
          ].join("\n"),
        },
      ];
    },
  },
  {
    name: "nextcloud_upload_replace_link",
    actionId: "files.edit",
    title: "Nextcloud: Datei ersetzen (hochladen)",
    description:
      `Gibt eine kurzlebige Adresse, um eine bestehende Datei durch eine neue Fassung zu ersetzen (HTTP PUT, höchstens ${MB}). Braucht die Version aus nextcloud_download_link oder nextcloud_read_file; hat sich die Datei inzwischen geändert, wird abgelehnt. Die alte Fassung bleibt in den Versionen der Nextcloud. Die Adresse gilt 15 Minuten und nur einmal.`,
    objectParam: "path",
    objectMatch: "path",
    inputSchema: { path: pathParam, version: versionParam },
    async run(ctx, input, target) {
      const object = single(target);
      const dav = new NextcloudDav(ctx);
      const entry = await replaceableFile(ctx, dav, input.path, input.version);
      const { url, expiresAt } = await issue(ctx)({ kind: "upload", path: entry.path, version: entry.etag! });
      return [
        {
          id: `upload:${entry.path}`,
          ...logRef(entry),
          title: entry.name,
          objectExternalId: object.externalId,
          text: [
            `Upload-Adresse zum Ersetzen von ${entry.path} (gilt ${minutes(expiresAt)} Minuten, nur einmal): ${url}`,
            `Beispiel: curl -fsS -X PUT -H 'content-type: application/octet-stream' --data-binary @'${entry.name.replace(/'/g, "")}' '${url}'`,
          ].join("\n"),
        },
      ];
    },
  },
];

/** Einlösen der Adressen: dieselben Prüfungen wie beim Ausstellen, dazu die Version beim Ersetzen (`If-Match`). */
const transfer: FileTransfer = {
  async download(ctx, request, maxBytes) {
    const dav = new NextcloudDav(ctx);
    const entry = await visibleFile(ctx, dav, request.path);
    const { bytes, contentType } = await dav.read(entry.path, maxBytes);
    return { bytes, contentType: contentType ?? entry.contentType ?? "application/octet-stream", name: entry.name, ...logRef(entry) };
  },
  async upload(ctx, request, bytes, contentType) {
    const dav = new NextcloudDav(ctx);
    if (request.version) {
      const entry = await replaceableFile(ctx, dav, request.path, request.version);
      const type = contentType === "application/octet-stream" && entry.contentType ? entry.contentType : contentType;
      return { path: entry.path, message: await saveBytes(ctx, dav, entry, request.version, bytes, type), ...logRef(entry) };
    }
    const folder = await creatableFolder(ctx, dav, request.path);
    const name = String(request.fileName ?? "").trim();
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const path = `${folder.path}/${attempt === 1 ? name : `${stem} (${attempt})${extension}`}`;
      if (await dav.create(path, bytes, contentType)) {
        return { path, message: `Gespeichert in ${path} (${size(bytes.byteLength)}).`, ...(await createdRef(dav, path)) };
      }
    }
    throw new UserFacingError("Zu viele Dateien mit diesem Namen. Bitte einen anderen Namen wählen.");
  },
};

export const nextcloudConnector: Connector = {
  kind: "nextcloud",
  label: "Nextcloud",
  actions: [
    { id: "folders.list", label: "Ordner auflisten", level: "read", objectKinds: FOLDER },
    { id: "files.list", label: "Dateien auflisten", level: "read", objectKinds: FOLDER },
    { id: "files.search", label: "Dateien suchen", level: "read", objectKinds: FOLDER },
    { id: "files.read", label: "Datei lesen", level: "read", objectKinds: FOLDER },
    { id: "files.download", label: "Datei herunterladen", level: "read", objectKinds: FOLDER },
    { id: "files.create", label: "Datei anlegen", level: "draft", objectKinds: FOLDER },
    { id: "files.edit", label: "Datei bearbeiten", level: "draft", objectKinds: FOLDER },
    { id: "files.rename", label: "Datei umbenennen", level: "draft", objectKinds: FOLDER },
    { id: "folders.create", label: "Ordner anlegen", level: "draft", objectKinds: FOLDER },
    { id: "folders.rename", label: "Ordner umbenennen", level: "draft", objectKinds: FOLDER },
    { id: "files.move", label: "Datei oder Ordner verschieben", level: "execute", objectKinds: FOLDER },
    { id: "files.delete", label: "Datei oder Ordner löschen", level: "execute", objectKinds: FOLDER },
    ...calendarActions,
  ],
  tools: [...readTools, ...transferTools, ...writeTools, ...editTools, ...executeTools, ...calendarTools],
  transfer,
  healthCheck,
  listObjects,
  writeTargetProblem(object) {
    if (object.kind === CALENDAR_KIND) return (object.metadata as Partial<CalendarMeta>).writable ? null : "in der Nextcloud nur lesend geteilt";
    // Schreibziel ist jeder Ordner, in dem das Konto Dateien anlegen darf (KONZEPT.md, Abschnitt 8, „Überarbeitung“).
    const permissions = (object.metadata as Partial<FolderMeta>).permissions ?? "";
    return permissions !== "" && !canCreate(permissions) ? "in der Nextcloud nur lesbar" : null;
  },
  publicNote(object) {
    return (object.metadata as Partial<FolderMeta>).publicLink ? "Öffentlicher Link in der Nextcloud" : null;
  },
};
