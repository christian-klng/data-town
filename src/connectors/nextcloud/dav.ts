import net from "node:net";
import tls from "node:tls";
import { AccessError, UserFacingError, type ConnectorContext } from "../types.js";

/**
 * WebDAV- und OCS-Zugriff auf Nextcloud mit dem technischen Nutzer und seinem App-Passwort (Zugangsmuster B).
 * Nur die Bausteine, die der Connector braucht: PROPFIND, SEARCH, GET, PUT, MKCOL, MOVE, DELETE, Versions-Labels,
 * Nutzerdaten und Capabilities.
 */

export interface NextcloudConfig {
  /** Basisadresse, z.B. https://cloud.firma.de */
  url: string;
  /** Anmeldename des technischen Nutzers, wie im Formular eingetragen (Nutzer-ID oder E-Mail). */
  user: string;
}

export interface NextcloudCredentials {
  appPassword: string;
}

export function nextcloudConfig(ctx: Pick<ConnectorContext, "source">): NextcloudConfig {
  return ctx.source.config as unknown as NextcloudConfig;
}

// ---- Kleines XML-Lesen (nur für DAV-Antworten) ----------------------------------------------------------------

export interface XmlNode {
  name: string;
  local: string;
  children: XmlNode[];
  text: string;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Fehler einer Änderung in Worten, die die KI sehen darf. */
function changeError(status: number, path: string, verb: string): Error {
  if (status === 412) return new UserFacingError(`${path} wurde inzwischen geändert. Bitte die Datei neu lesen und mit der neuen Version erneut versuchen.`);
  if (status === 423) return new UserFacingError(`${path} ist in der Nextcloud gerade gesperrt (z.B. geöffnet). Bitte später erneut versuchen.`);
  if (status === 403) return new UserFacingError(`Die Nextcloud erlaubt nicht, ${path} zu ${verb}.`);
  if (status === 404) return new UserFacingError(`Nicht gefunden: ${path}`);
  if (status === 409) return new UserFacingError(`Der Zielordner für ${path} fehlt.`);
  return new Error(`Nextcloud antwortet mit ${status} beim ${verb === "ändern" ? "Ändern" : verb === "löschen" ? "Löschen" : "Verschieben"}.`);
}

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#root", local: "#root", children: [], text: "" };
  const stack: XmlNode[] = [root];
  const pattern = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s>/!?]+)([^>]*?)(\/?)>|([^<]+)/g;
  for (const match of xml.matchAll(pattern)) {
    const top = stack[stack.length - 1]!;
    if (match[1] !== undefined) top.text += match[1];
    else if (match[2] !== undefined) {
      if (stack.length > 1) stack.pop();
    } else if (match[3] !== undefined) {
      const name = match[3];
      const node: XmlNode = { name, local: name.includes(":") ? name.slice(name.indexOf(":") + 1) : name, children: [], text: "" };
      top.children.push(node);
      if (!match[5]) stack.push(node);
    } else if (match[6] !== undefined) top.text += decodeEntities(match[6]);
  }
  return root;
}

export function child(node: XmlNode | undefined, local: string): XmlNode | undefined {
  return node?.children.find((candidate) => candidate.local === local);
}

function all(node: XmlNode, local: string): XmlNode[] {
  const found: XmlNode[] = [];
  const visit = (current: XmlNode) => {
    for (const next of current.children) {
      if (next.local === local) found.push(next);
      else visit(next);
    }
  };
  visit(node);
  return found;
}

// ---- Einträge ---------------------------------------------------------------------------------------------------

export interface DavEntry {
  /** Pfad relativ zum Bereich des technischen Nutzers, ohne führenden Schrägstrich ("" = oberste Ebene). */
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modified: string | null;
  contentType: string | null;
  /** Nextcloud-Rechte als Buchstaben, z.B. "SRGDNVCK" (S = geteilt, W/C/K = schreiben/anlegen). */
  permissions: string;
  fileId: string | null;
  /** Versionskennung (ETag) ohne Anführungszeichen. Ändert sich mit jedem Schreiben. */
  etag: string | null;
  /** Öffentlicher Link vorhanden. Nur gefragt mit `shareTypes`, sonst false. */
  publicLink: boolean;
}

/** Was die Nextcloud kann (Capabilities): Versionen, Papierkorb, Labels für Versionen. */
export interface NextcloudCapabilities {
  versioning: boolean;
  undelete: boolean;
  versionLabeling: boolean;
}

/** ETag ohne Anführungszeichen und ohne schwache Kennzeichnung („W/“). */
export function cleanEtag(value: string | null | undefined): string | null {
  const clean = (value ?? "").trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  return clean || null;
}

/** Art einer Freigabe in der Nextcloud: öffentlicher Link. */
const SHARE_TYPE_LINK = "3";

const PROPS = `<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/><oc:permissions/><oc:fileid/><oc:size/><d:getetag/></d:prop>`;
const NS = `xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"`;

export function encodePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export function cleanPath(path: string): string {
  const parts = path.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) throw new UserFacingError("Ungültiger Pfad.");
  return parts.join("/");
}

/**
 * Nutzer-ID je Nextcloud und Anmeldename. Angemeldet wird mit dem eingetragenen Namen, die WebDAV-Pfade
 * (/remote.php/dav/files/‹id›/) brauchen aber die ID, die Nextcloud selbst meldet. Bei einer Anmeldung per
 * E-Mail unterscheiden sich beide. Die ID eines Nutzers ändert sich in Nextcloud nie.
 */
const userIds = new Map<string, string>();

export class NextcloudDav {
  private readonly base: string;
  constructor(
    private readonly ctx: ConnectorContext,
    private readonly config = nextcloudConfig(ctx),
  ) {
    this.base = config.url.replace(/\/+$/, "");
  }

  private get cacheKey(): string {
    return `${this.base}\n${this.config.user}`;
  }

  /** Nutzer-ID des technischen Nutzers, wie Nextcloud sie meldet (einmal abgefragt, dann gemerkt). */
  async userId(): Promise<string> {
    return userIds.get(this.cacheKey) ?? (await this.currentUser()).id;
  }

  async filesRoot(): Promise<string> {
    return `${this.base}/remote.php/dav/files/${encodeURIComponent(await this.userId())}/`;
  }

  private async authHeader(): Promise<string> {
    const { appPassword } = await this.ctx.credentials.get<NextcloudCredentials>();
    return `Basic ${Buffer.from(`${this.config.user}:${appPassword}`).toString("base64")}`;
  }

  async request(method: string, url: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}): Promise<Response> {
    let response: Response;
    try {
      response = await this.ctx.fetch(url, {
        method,
        headers: { authorization: await this.authHeader(), "ocs-apirequest": "true", ...(init.headers ?? {}) },
        body: init.body as RequestInit["body"],
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(`Nextcloud nicht erreichbar: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401) throw new AccessError("Nextcloud lehnt das App-Passwort des technischen Nutzers ab.");
    return response;
  }

  /** Bereich-relativer Pfad aus einer href der DAV-Antwort. */
  private relative(href: string, filesRoot: string): string {
    const root = new URL(filesRoot).pathname;
    const path = decodeURIComponent(new URL(href, filesRoot).pathname);
    const prefix = decodeURIComponent(root);
    return cleanPath(path.startsWith(prefix) ? path.slice(prefix.length) : path);
  }

  private entries(xml: string, filesRoot: string): DavEntry[] {
    const tree = parseXml(xml);
    return all(tree, "response").map((response) => {
      const href = child(response, "href")?.text.trim() ?? "";
      const ok = all(response, "propstat").find((propstat) => /\s200\s/.test(` ${child(propstat, "status")?.text ?? ""} `)) ?? all(response, "propstat")[0];
      const prop = child(ok, "prop");
      const isDir = Boolean(child(child(prop, "resourcetype"), "collection"));
      const path = this.relative(href, filesRoot);
      const size = Number(child(prop, "getcontentlength")?.text || child(prop, "size")?.text || 0);
      return {
        path,
        name: path.split("/").pop() ?? "",
        isDir,
        size: Number.isFinite(size) ? size : 0,
        modified: child(prop, "getlastmodified")?.text.trim() || null,
        contentType: child(prop, "getcontenttype")?.text.trim() || null,
        permissions: child(prop, "permissions")?.text.trim() ?? "",
        fileId: child(prop, "fileid")?.text.trim() || null,
        etag: cleanEtag(child(prop, "getetag")?.text),
        publicLink: (child(prop, "share-types")?.children ?? []).some((type) => type.text.trim() === SHARE_TYPE_LINK),
      };
    });
  }

  /**
   * Inhalt eines Ordners (ohne den Ordner selbst) bzw. die Angaben einer Datei. `shareTypes` fragt auch nach
   * Freigaben; das kostet die Nextcloud mehr, deshalb nur bei der Synchronisierung.
   */
  async list(path: string, options: { shareTypes?: boolean } = {}): Promise<{ self: DavEntry; children: DavEntry[] }> {
    const clean = cleanPath(path);
    const root = await this.filesRoot();
    const props = options.shareTypes ? PROPS.replace("</d:prop>", "<oc:share-types/></d:prop>") : PROPS;
    const response = await this.request("PROPFIND", `${root}${encodePath(clean)}${clean ? "/" : ""}`, {
      body: `<?xml version="1.0"?><d:propfind ${NS}>${props}</d:propfind>`,
      headers: { depth: "1", "content-type": "application/xml; charset=utf-8" },
    });
    if (response.status === 404) throw new UserFacingError(`Nicht gefunden: ${clean || "/"}`);
    if (response.status !== 207) throw new Error(`Nextcloud antwortet mit ${response.status} auf PROPFIND.`);
    const entries = this.entries(await response.text(), root);
    const self = entries.find((entry) => entry.path === clean) ?? { path: clean, name: clean.split("/").pop() ?? "", isDir: true, size: 0, modified: null, contentType: null, permissions: "", fileId: null, etag: null, publicLink: false };
    return { self, children: entries.filter((entry) => entry.path !== clean) };
  }

  /** Angaben zu genau einem Eintrag oder null. */
  async stat(path: string): Promise<DavEntry | null> {
    const clean = cleanPath(path);
    const root = await this.filesRoot();
    const response = await this.request("PROPFIND", `${root}${encodePath(clean)}`, {
      body: `<?xml version="1.0"?><d:propfind ${NS}>${PROPS}</d:propfind>`,
      headers: { depth: "0", "content-type": "application/xml; charset=utf-8" },
    });
    if (response.status === 404) return null;
    if (response.status !== 207) throw new Error(`Nextcloud antwortet mit ${response.status} auf PROPFIND.`);
    return this.entries(await response.text(), root)[0] ?? null;
  }

  /** Dateisuche nach Namen (WebDAV SEARCH, RFC 5323) unter einem Ordner. */
  async search(scope: string, query: string, limit: number): Promise<DavEntry[]> {
    const clean = cleanPath(scope);
    const id = await this.userId();
    const like = `%${query.replace(/[%_\\]/g, (char) => `\\${char}`)}%`;
    const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<d:searchrequest ${NS}>
  <d:basicsearch>
    <d:select>${PROPS}</d:select>
    <d:from><d:scope><d:href>/files/${escapeXml(id)}/${escapeXml(clean)}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:like><d:prop><d:displayname/></d:prop><d:literal>${escapeXml(like)}</d:literal></d:like></d:where>
    <d:orderby/>
    <d:limit><d:nresults>${limit}</d:nresults></d:limit>
  </d:basicsearch>
</d:searchrequest>`;
    const response = await this.request("SEARCH", `${this.base}/remote.php/dav/`, {
      body,
      headers: { "content-type": "text/xml; charset=utf-8" },
    });
    if (response.status !== 207) throw new Error(`Nextcloud antwortet mit ${response.status} auf SEARCH.`);
    return this.entries(await response.text(), await this.filesRoot()).filter((entry) => entry.path !== clean);
  }

  async read(path: string, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string | null; size: number; etag: string | null }> {
    const clean = cleanPath(path);
    const response = await this.request("GET", `${await this.filesRoot()}${encodePath(clean)}`);
    if (response.status === 404) throw new UserFacingError(`Nicht gefunden: ${clean}`);
    if (!response.ok) throw new Error(`Nextcloud antwortet mit ${response.status} auf GET.`);
    const size = Number(response.headers.get("content-length") ?? 0);
    if (size > maxBytes) {
      await response.body?.cancel();
      throw new UserFacingError(`Die Datei ist zu groß (${Math.round(size / 1048576)} MB).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new UserFacingError(`Die Datei ist zu groß (${Math.round(bytes.byteLength / 1048576)} MB).`);
    return { bytes, contentType: response.headers.get("content-type"), size: bytes.byteLength, etag: cleanEtag(response.headers.get("etag")) };
  }

  /** Legt einen Ordner an. true = neu, false = gab es schon. */
  async mkcol(path: string): Promise<boolean> {
    const response = await this.request("MKCOL", `${await this.filesRoot()}${encodePath(cleanPath(path))}`);
    if (response.status === 201) return true;
    if (response.status === 405) return false;
    throw new UserFacingError(`Ordner ${path} lässt sich nicht anlegen (${response.status}).`);
  }

  /** Schreibt eine neue Datei. Überschreibt nie: Gibt es sie schon, liefert es false. */
  async create(path: string, body: Uint8Array, contentType: string): Promise<boolean> {
    const response = await this.request("PUT", `${await this.filesRoot()}${encodePath(cleanPath(path))}`, {
      body,
      headers: { "content-type": contentType, "if-none-match": "*" },
    });
    if (response.status === 412) return false;
    if (response.status === 201 || response.status === 204) return true;
    throw new UserFacingError(`Die Datei lässt sich nicht schreiben (${response.status}).`);
  }

  /**
   * Ersetzt den Inhalt einer bestehenden Datei, nur wenn sie noch die erwartete Version hat (`If-Match`).
   * Liefert die neue Versionskennung, wenn die Nextcloud sie meldet.
   */
  async replace(path: string, body: Uint8Array, contentType: string, etag: string): Promise<string | null> {
    const clean = cleanPath(path);
    const response = await this.request("PUT", `${await this.filesRoot()}${encodePath(clean)}`, {
      body,
      headers: { "content-type": contentType, "if-match": `"${etag}"` },
    });
    if (response.status === 201 || response.status === 204 || response.status === 200) return cleanEtag(response.headers.get("etag"));
    throw changeError(response.status, clean, "ändern");
  }

  /** Verschiebt oder benennt um. Überschreibt nie (`Overwrite: F`). */
  async move(from: string, to: string): Promise<void> {
    const root = await this.filesRoot();
    const source = cleanPath(from);
    const destination = cleanPath(to);
    const response = await this.request("MOVE", `${root}${encodePath(source)}`, {
      headers: { destination: `${root}${encodePath(destination)}`, overwrite: "F" },
    });
    if (response.status === 201 || response.status === 204) return;
    if (response.status === 412) throw new UserFacingError(`${destination} gibt es schon. Überschrieben wird nie, bitte einen anderen Namen wählen.`);
    throw changeError(response.status, source, "verschieben");
  }

  /** Löscht eine Datei oder einen Ordner. Ist der Papierkorb der Nextcloud aktiv, landet es dort. */
  async delete(path: string): Promise<void> {
    const clean = cleanPath(path);
    const response = await this.request("DELETE", `${await this.filesRoot()}${encodePath(clean)}`);
    if (response.status === 204 || response.status === 200) return;
    throw changeError(response.status, clean, "löschen");
  }

  /** Capabilities der Nextcloud (OCS). Fehlt eine Angabe, gilt sie als aus. */
  async capabilities(): Promise<NextcloudCapabilities> {
    const response = await this.request("GET", `${this.base}/ocs/v2.php/cloud/capabilities?format=json`, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`Nextcloud antwortet mit ${response.status} auf die Capabilities.`);
    const json = (await response.json()) as { ocs?: { data?: { capabilities?: { files?: { versioning?: boolean; undelete?: boolean; version_labeling?: boolean } } } } };
    const files = json.ocs?.data?.capabilities?.files ?? {};
    return { versioning: files.versioning === true, undelete: files.undelete === true, versionLabeling: files.version_labeling === true };
  }

  /**
   * Gibt der aktuellen Version einer Datei ein Label (Versionen-Seitenleiste, ab Nextcloud 26). Die aktuelle Version
   * heißt dort nach ihrer Änderungszeit in Sekunden. Liefert false, wenn die Nextcloud es nicht annimmt.
   */
  async labelVersion(fileId: string, modified: string, label: string): Promise<boolean> {
    const seconds = Math.floor(new Date(modified).getTime() / 1000);
    if (!Number.isFinite(seconds)) return false;
    const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const url = `${this.base}/remote.php/dav/versions/${encodeURIComponent(await this.userId())}/versions/${encodeURIComponent(fileId)}/${seconds}`;
    const response = await this.request("PROPPATCH", url, {
      body: `<?xml version="1.0"?><d:propertyupdate ${NS}><d:set><d:prop><nc:version-label>${escapeXml(label)}</nc:version-label></d:prop></d:set></d:propertyupdate>`,
      headers: { "content-type": "application/xml; charset=utf-8" },
    });
    return response.status === 207 || response.status === 200 || response.status === 204;
  }

  /** Nutzerdaten des technischen Nutzers (OCS), u.a. seine Gruppen. */
  async currentUser(): Promise<{ id: string; groups: string[]; displayName: string | null }> {
    const response = await this.request("GET", `${this.base}/ocs/v2.php/cloud/user?format=json`, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`Nextcloud antwortet mit ${response.status} auf die Nutzerdaten.`);
    const json = (await response.json()) as { ocs?: { data?: { id?: string; groups?: string[]; "display-name"?: string; displayname?: string } } };
    const data = json.ocs?.data ?? {};
    const id = data.id ?? this.config.user;
    userIds.set(this.cacheKey, id);
    return { id, groups: data.groups ?? [], displayName: data["display-name"] ?? data.displayname ?? null };
  }

  async status(): Promise<{ installed: boolean; version: string | null; maintenance: boolean }> {
    let response: Response;
    try {
      response = await this.ctx.fetch(`${this.base}/status.php`, { signal: AbortSignal.timeout(15_000), redirect: "manual" });
    } catch (error) {
      throw new Error(`Nextcloud nicht erreichbar: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new Error(`Nextcloud antwortet mit ${response.status} auf status.php.`);
    const json = (await response.json()) as { installed?: boolean; versionstring?: string; maintenance?: boolean };
    return { installed: Boolean(json.installed), version: json.versionstring ?? null, maintenance: Boolean(json.maintenance) };
  }
}

/** Zertifikat einer HTTPS-Adresse, ohne es abzulehnen (die Bewertung macht die Gesundheitsprüfung). */
export function httpsCertificate(url: string, timeoutMs = 10_000): Promise<{ validTo: Date; authorized: boolean; error?: string } | { error: string }> {
  const target = new URL(url);
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: target.hostname,
      port: Number(target.port || 443),
      servername: net.isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ error: "Zeitüberschreitung beim Verbinden." });
    }, timeoutMs);
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ error: error.message });
    });
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate();
      socket.destroy();
      if (!cert?.valid_to) return resolve({ error: "Kein Zertifikat erhalten." });
      resolve({ validTo: new Date(cert.valid_to), authorized: socket.authorized, error: socket.authorizationError ? String(socket.authorizationError) : undefined });
    });
  });
}
