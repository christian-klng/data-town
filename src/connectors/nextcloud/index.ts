import { z } from "zod";
import { isTextLike } from "../imap/mime.js";
import {
  attributionFooter,
  isHidden,
  levelAllows,
  UserFacingError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type DiscoveredObject,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { cleanPath, httpsCertificate, NextcloudDav, nextcloudConfig, type DavEntry } from "./dav.js";

/**
 * Nextcloud-Connector (tief, Zugangsmuster B). Der technische Nutzer sieht nur, was für ihn freigegeben ist.
 * Objekte: diese Ordner mit Unterordnern als Baum (bis 3 Ebenen) und die KI-Ablage (KONZEPT.md, Abschnitt 8).
 *
 * Stufen:
 * - 👁 Ordner auflisten, Dateien suchen, Datei lesen,
 * - ✏️ Datei in die KI-Ablage schreiben, nach „KI-Ablage/‹Person›/“, nie überschreibend.
 * ⚡ (Überschreiben, Löschen, Freigabelink) kommt nicht in M4: Die Quelle geht höchstens bis „Lesen + Entwürfe“.
 */

export const ABLAGE = "KI-Ablage";
const MAX_DEPTH = 3;
const MAX_OBJECTS = 2000;
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 100_000;
const CERT_WARN_DAYS = 14;

interface FolderMeta {
  path: string;
  fileId: string | null;
  permissions: string;
  [key: string]: unknown;
}

const isShared = (entry: DavEntry) => /[SM]/.test(entry.permissions);
const canWrite = (permissions: string) => /[WCK]/.test(permissions);

function objectPath(object: SourceObject): string {
  return (object.metadata as FolderMeta).path ?? object.name;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function truncate(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt, ${text.length} Zeichen insgesamt]` : text;
}

/** Ordnername für eine Person in der KI-Ablage: ohne Zeichen, die in Pfaden stören. */
export function personFolder(label: string): string {
  const clean = label.replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.slice(0, 80) || "Unbekannt";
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
    checks.push({ id: "access", label: "Zugang", status: "green", message: `Angemeldet als technischer Nutzer ${user.id}.` });
  } catch (error) {
    checks.push({ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) });
    return checks;
  }
  if (user.groups.includes("admin")) {
    checks.push({ id: "admin", label: "Technischer Nutzer", status: "red", message: "Mehr Rechte als vorgesehen: Der technische Nutzer ist Nextcloud-Admin." });
  } else {
    checks.push({ id: "admin", label: "Technischer Nutzer", status: "green", message: "Kein Admin, sieht nur freigegebene Ordner." });
  }

  const root = await dav.list("");
  const shared = root.children.filter((entry) => entry.isDir && isShared(entry));
  checks.push(
    shared.length
      ? { id: "folders", label: "Freigegebene Ordner", status: "green", message: `${shared.length} Ordner für den technischen Nutzer freigegeben.` }
      : { id: "folders", label: "Freigegebene Ordner", status: "yellow", message: "Noch keine Ordner für den technischen Nutzer freigegeben." },
  );

  const level = ctx.source.accessLevel ?? "read";
  const writable = shared.filter((entry) => canWrite(entry.permissions)).map((entry) => entry.path);
  if (writable.length && level === "read") {
    checks.push({ id: "permissions", label: "Rechte", status: "red", message: `Mehr Rechte als vorgesehen: Schreibrecht auf ${writable.join(", ")}.` });
  } else if (writable.length) {
    checks.push({ id: "permissions", label: "Rechte", status: "green", message: `Schreibrecht auf ${writable.join(", ")}. data-town schreibt trotzdem nur in die KI-Ablage.` });
  } else {
    checks.push({ id: "permissions", label: "Rechte", status: "green", message: "Nur Leserechte auf den freigegebenen Ordnern." });
  }

  if (levelAllows(level, "draft")) {
    // Die KI-Ablage legt data-town bei Bedarf an (KONZEPT.md, Abschnitt 8).
    let ablage = root.children.find((entry) => entry.isDir && entry.name === ABLAGE) ?? null;
    if (!ablage) {
      try {
        await dav.mkcol(ABLAGE);
        ablage = await dav.stat(ABLAGE);
      } catch {
        ablage = null;
      }
    }
    checks.push(
      !ablage
        ? { id: "ablage", label: "KI-Ablage", status: "yellow", message: `Der Ordner „${ABLAGE}“ fehlt und lässt sich nicht anlegen.` }
        : !canWrite(ablage.permissions) && ablage.permissions !== ""
          ? { id: "ablage", label: "KI-Ablage", status: "yellow", message: `Der Ordner „${ABLAGE}“ ist nicht beschreibbar.` }
          : { id: "ablage", label: "KI-Ablage", status: "green", message: `„${ABLAGE}“ ist vorhanden und beschreibbar.` },
    );
  }
  checks.push({ id: "expiry", label: "Ablauf", status: "green", message: "Das App-Passwort läuft nicht ab." });
  return checks;
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  const dav = new NextcloudDav(ctx);
  const objects: DiscoveredObject[] = [];
  const root = await dav.list("");
  const ablage = root.children.find((entry) => entry.isDir && entry.name === ABLAGE);
  if (ablage) {
    objects.push({
      externalId: "ablage",
      kind: "ablage",
      name: ABLAGE,
      metadata: { path: ablage.path, fileId: ablage.fileId, permissions: ablage.permissions, writeTarget: true } satisfies FolderMeta,
    });
  }
  const queue: { entry: DavEntry; parent: string | null; depth: number }[] = root.children
    .filter((entry) => entry.isDir && isShared(entry) && entry.name !== ABLAGE)
    .map((entry) => ({ entry, parent: null, depth: 1 }));
  while (queue.length && objects.length < MAX_OBJECTS) {
    const { entry, parent, depth } = queue.shift()!;
    const externalId = entry.fileId ? `fileid:${entry.fileId}` : `path:${entry.path}`;
    objects.push({
      externalId,
      kind: "folder",
      name: entry.path,
      metadata: { path: entry.path, fileId: entry.fileId, permissions: entry.permissions } satisfies FolderMeta,
      ...(parent ? { parentExternalId: parent } : {}),
    });
    if (depth >= MAX_DEPTH) continue;
    const { children } = await dav.list(entry.path);
    for (const next of children) if (next.isDir) queue.push({ entry: next, parent: externalId, depth: depth + 1 });
  }
  return objects;
}

// ---- Werkzeuge ---------------------------------------------------------------------------------------------------

const pathParam = z.string().min(1).max(1000).describe('Pfad wie in nextcloud_list_folders, z.B. "Vertrieb/Angebote" oder "Vertrieb/Angebote/2026.pdf"');

function entryLine(entry: DavEntry): string {
  return entry.isDir
    ? `📁 ${entry.path}/`
    : `📄 ${entry.path} · ${size(entry.size)}${entry.modified ? ` · geändert ${new Date(entry.modified).toISOString().slice(0, 10)}` : ""}`;
}

/** Das tiefste der gegebenen Objekte, unter dem der Pfad liegt. */
function ownerObject(objects: SourceObject[], path: string): SourceObject | undefined {
  const value = path.toLowerCase();
  return objects
    .filter((object) => {
      const prefix = objectPath(object).toLowerCase();
      return value === prefix || value.startsWith(`${prefix}/`);
    })
    .sort((a, b) => objectPath(b).length - objectPath(a).length)[0];
}

const readTools: ToolDefinition[] = [
  {
    name: "nextcloud_list_folders",
    actionId: "folders.list",
    title: "Nextcloud: Ordner auflisten",
    description: "Listet die Nextcloud-Ordner, die für diesen Zugang freigegeben sind, und die KI-Ablage.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => ({
        id: `folder:${object.name}`,
        title: object.name,
        objectExternalId: object.externalId,
        text: object.kind === "ablage" ? `${object.name}/ (KI-Ablage: hier legt data-town geschriebene Dateien ab)` : `${object.name}/`,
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
        return [{ id: `file:${entry.path}`, title: entry.name, objectExternalId: object.externalId, text: `${head}\n\nDieses Format liefert data-town nicht als Text.` }];
      }
      const { bytes } = await dav.read(path, MAX_READ_BYTES);
      return [
        {
          id: `file:${entry.path}`,
          title: entry.name,
          objectExternalId: object.externalId,
          updatedAt: entry.modified ?? undefined,
          text: `${head}\n\n${truncate(new TextDecoder("utf-8").decode(bytes))}`,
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
    actionId: "ablage.write",
    title: "Nextcloud: Datei in die KI-Ablage schreiben",
    description:
      "Legt eine neue Textdatei in der KI-Ablage ab, im Ordner der Person, für die Sie handeln. Überschreibt nie: Gibt es den Namen schon, bekommt die Datei „(2)“.",
    fixedObjectKind: "ablage",
    inputSchema: {
      name: z
        .string()
        .min(1)
        .max(120)
        .regex(/^[^\\/:*?"<>|]+\.(md|txt|csv|json|html|xml)$/i, "Dateiname ohne Ordner, mit Endung .md, .txt, .csv, .json, .html oder .xml")
        .describe('Dateiname, z.B. "Zusammenfassung Angebot.md"'),
      content: z.string().min(1).max(1_000_000).describe("Inhalt der Datei (Text)"),
    },
    async run(ctx, input, target) {
      const ablage = single(target);
      if (ablage.kind !== "ablage") throw new UserFacingError("Geschrieben wird nur in die KI-Ablage.");
      const dav = new NextcloudDav(ctx);
      const folder = `${objectPath(ablage)}/${personFolder(ctx.actor?.label ?? "Unbekannt")}`;
      await dav.mkcol(objectPath(ablage)).catch(() => false);
      await dav.mkcol(folder);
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
          return [{ id: `file:${path}`, title: fileName, text: `Gespeichert in ${path} (${size(bytes.byteLength)}).` }];
        }
      }
      throw new UserFacingError("Zu viele Dateien mit diesem Namen. Bitte einen anderen Namen wählen.");
    },
  },
];

export const nextcloudConnector: Connector = {
  kind: "nextcloud",
  label: "Nextcloud",
  depth: "deep",
  maxAccessLevel: "draft",
  actions: [
    { id: "folders.list", label: "Ordner auflisten", level: "read" },
    { id: "files.list", label: "Dateien auflisten", level: "read" },
    { id: "files.search", label: "Dateien suchen", level: "read" },
    { id: "files.read", label: "Datei lesen", level: "read" },
    { id: "ablage.write", label: "Datei in KI-Ablage schreiben", level: "draft" },
  ],
  tools: [...readTools, ...writeTools],
  healthCheck,
  listObjects,
  writeTargetProblem(object) {
    // Schreibziel ist nur die KI-Ablage (KONZEPT.md, Abschnitt 8).
    return object.kind === "ablage" ? null : "nur die KI-Ablage ist Schreibziel";
  },
};
