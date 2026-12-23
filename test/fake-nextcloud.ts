import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Nachgebaute Nextcloud für Tests: WebDAV (PROPFIND, GET, PUT, MKCOL, MOVE, DELETE, SEARCH), status.php, die
 * OCS-Nutzerdaten und Capabilities, Versionen mit Labels, Papierkorb, Sperren und ETags (`If-Match`).
 * Ein technischer Nutzer "dt-tech" mit App-Passwort, Anmeldung auch per E-Mail; die Dateien liegen als Baum in `state.files`.
 */

export const NC_USER = "dt-tech";
export const NC_APP_PASSWORD = "app-passwort-nextcloud";
/** Anmeldung per E-Mail geht auch; die Nutzer-ID (und damit der WebDAV-Pfad) bleibt NC_USER. */
export const NC_LOGIN_EMAIL = "technik@firma.test";

export interface FakeNode {
  dir: boolean;
  /** Nextcloud-Rechte, z.B. "SRGDNV" (geteilt, nur lesen) oder "SRGDNVCK" (geteilt, schreiben). */
  permissions: string;
  content?: Buffer;
  contentType?: string;
  fileId: number;
  etag: string;
  modified: Date;
  /** Frühere Inhalte (Versionen), älteste zuerst. */
  versions: Buffer[];
  /** Arten der Freigaben, 3 = öffentlicher Link, 0 = Person. */
  shareTypes?: number[];
  /** Label der aktuellen Version (Versionen-Seitenleiste). */
  label?: string;
}

interface FakeInstance {
  start: string;
  end: string;
  lines: string[];
}

export interface FakeCalendar {
  name: string;
  /** Besitzer, z.B. "anna". Ohne Angabe gehört der Kalender dem Konto. */
  owner?: string;
  writable: boolean;
  components?: string[];
  /** Art, wie die Nextcloud sie meldet: normal, abonniert oder im Papierkorb. */
  type?: "calendar" | "subscribed" | "deleted";
  published?: boolean;
  /** Datei → aufgelöste Termine (VEVENT-Zeilen). Serien haben mehrere. */
  events: Map<string, FakeInstance[]>;
}

export interface FakeNextcloud {
  url: string;
  state: {
    /** Pfad ohne führenden Schrägstrich → Eintrag. "" ist die oberste Ebene des technischen Nutzers. */
    files: Map<string, FakeNode>;
    groups: string[];
    maintenance: boolean;
    capabilities: { versioning: boolean; undelete: boolean; versionLabeling: boolean };
    /** Gesperrte Pfade (z.B. in Nextcloud Office geöffnet): Ändern, Verschieben und Löschen liefern 423. */
    locked: Set<string>;
    /** Gelöschte Einträge im Papierkorb. */
    trash: { path: string; node: FakeNode }[];
    calendars: Map<string, FakeCalendar>;
    /** Kalender antworten mit 500. */
    calendarsBroken: boolean;
    /** Papierkorb für Termine; aus: Aufbewahrung 0. */
    calendarTrash: boolean;
    deletedEvents: string[];
  };
  /** Methode und Pfad aller Anfragen. */
  requests: string[];
  add(path: string, node: Omit<Partial<FakeNode>, "content" | "versions" | "etag" | "modified"> & { content?: string | Buffer }): void;
  /** Ändert eine Datei wie eine Person in der Nextcloud (neue Version, neuer ETag). */
  edit(path: string, content: string): void;
  close(): Promise<void>;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function startFakeNextcloud(): Promise<FakeNextcloud> {
  let nextId = 100;
  let nextEtag = 1;
  const etag = () => `e${nextEtag++}`;
  const START = new Date("2026-12-01T09:00:00Z");
  const node = (fields: Partial<FakeNode> & { dir: boolean; permissions: string }): FakeNode => ({
    fileId: nextId++,
    etag: etag(),
    modified: START,
    versions: [],
    ...fields,
  });
  const files = new Map<string, FakeNode>([["", node({ dir: true, permissions: "RGDNVCK" })]]);
  const state: FakeNextcloud["state"] = {
    files,
    groups: ["mitarbeitende"],
    maintenance: false,
    capabilities: { versioning: true, undelete: true, versionLabeling: true },
    locked: new Set(),
    trash: [],
    calendars: new Map(),
    calendarsBroken: false,
    calendarTrash: true,
    deletedEvents: [],
  };
  const requests: string[] = [];
  // Änderungszeit in ganzen Sekunden, jede Änderung eine Sekunde später (die Versionen heißen danach).
  let clock = Math.floor(Date.now() / 1000);
  const tick = () => new Date((clock += 1) * 1000);
  const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  const under = (path: string) => [...files.keys()].filter((candidate) => candidate === path || candidate.startsWith(`${path}/`));

  const add: FakeNextcloud["add"] = (path, fields) => {
    const parts = path.split("/").filter(Boolean);
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join("/");
      if (!files.has(parent)) files.set(parent, nodeOf({ dir: true, permissions: fields.permissions ?? "SRGDNV" }));
    }
    files.set(
      parts.join("/"),
      nodeOf({
        dir: fields.dir ?? fields.content === undefined,
        permissions: fields.permissions ?? "SRGDNV",
        content: fields.content === undefined ? undefined : Buffer.from(fields.content),
        contentType: fields.contentType ?? (fields.content === undefined ? undefined : "text/plain"),
        ...(fields.shareTypes ? { shareTypes: fields.shareTypes } : {}),
        ...(fields.fileId ? { fileId: fields.fileId } : {}),
      }),
    );
  };
  const nodeOf = node;
  const edit: FakeNextcloud["edit"] = (path, content) => {
    const current = files.get(path)!;
    files.set(path, { ...current, versions: [...current.versions, current.content ?? Buffer.alloc(0)], content: Buffer.from(content), etag: etag(), modified: tick(), label: undefined });
  };

  const root = `/remote.php/dav/files/${NC_USER}/`;
  const href = (path: string, node: FakeNode) =>
    `${root}${path
      .split("/")
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join("/")}${node.dir && path ? "/" : ""}`;

  const propResponse = (path: string, node: FakeNode, withShares = false) => `<d:response>
<d:href>${escapeXml(href(path, node))}</d:href>
<d:propstat><d:prop>
<d:resourcetype>${node.dir ? "<d:collection/>" : ""}</d:resourcetype>
${node.dir ? "" : `<d:getcontentlength>${node.content?.length ?? 0}</d:getcontentlength><d:getcontenttype>${escapeXml(node.contentType ?? "application/octet-stream")}</d:getcontenttype>`}
<d:getlastmodified>${node.modified.toUTCString()}</d:getlastmodified>
<d:getetag>&quot;${node.etag}&quot;</d:getetag>
<oc:permissions>${node.permissions}</oc:permissions>
<oc:fileid>${node.fileId}</oc:fileid>
<oc:size>${node.content?.length ?? 0}</oc:size>
${withShares ? `<oc:share-types>${(node.shareTypes ?? []).map((type) => `<oc:share-type>${type}</oc:share-type>`).join("")}</oc:share-types>` : ""}
</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
</d:response>`;

  const multistatus = (parts: string[]) =>
    `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">${parts.join("")}</d:multistatus>`;

  const childrenOf = (path: string) =>
    [...files.entries()].filter(([candidate]) => {
      if (candidate === path || candidate === "") return false;
      const parent = candidate.includes("/") ? candidate.slice(0, candidate.lastIndexOf("/")) : "";
      return parent === path;
    });

  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? "/", "http://localhost");
      requests.push(`${request.method} ${decodeURIComponent(url.pathname)}`);
      const send = (status: number, text: string | Buffer = "", headers: Record<string, string> = {}) => {
        response.writeHead(status, headers);
        response.end(text);
      };

      if (url.pathname === "/status.php") {
        return send(200, JSON.stringify({ installed: true, maintenance: state.maintenance, versionstring: "31.0.0" }), { "content-type": "application/json" });
      }

      const auth = request.headers.authorization ?? "";
      const accepted = [NC_USER, NC_LOGIN_EMAIL].map((login) => `Basic ${Buffer.from(`${login}:${NC_APP_PASSWORD}`).toString("base64")}`);
      if (!accepted.includes(auth)) return send(401, "Unauthorized");

      if (url.pathname === "/ocs/v2.php/cloud/user") {
        return send(200, JSON.stringify({ ocs: { meta: { status: "ok" }, data: { id: NC_USER, "display-name": "data-town", groups: state.groups } } }), {
          "content-type": "application/json",
        });
      }

      if (url.pathname === "/ocs/v2.php/cloud/capabilities") {
        const caps = state.capabilities;
        return send(
          200,
          JSON.stringify({ ocs: { meta: { status: "ok" }, data: { capabilities: { files: { versioning: caps.versioning, undelete: caps.undelete, version_labeling: caps.versionLabeling } } } } }),
          { "content-type": "application/json" },
        );
      }

      const versionsRoot = `/remote.php/dav/versions/${NC_USER}/versions/`;
      if (request.method === "PROPPATCH" && url.pathname.startsWith(versionsRoot)) {
        if (!state.capabilities.versioning || !state.capabilities.versionLabeling) return send(405);
        const [fileId, seconds] = url.pathname.slice(versionsRoot.length).split("/");
        const file = [...files.values()].find((candidate) => String(candidate.fileId) === fileId);
        if (!file || Math.floor(file.modified.getTime() / 1000) !== Number(seconds)) return send(404);
        file.label = (/<nc:version-label>([^<]*)<\/nc:version-label>/.exec(body.toString("utf8"))?.[1] ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
        return send(207, multistatus([]), { "content-type": "application/xml" });
      }

      if (request.method === "SEARCH" && url.pathname === "/remote.php/dav/") {
        const xml = body.toString("utf8");
        const scope = /<d:href>\/files\/[^/]+\/([^<]*)<\/d:href>/.exec(xml)?.[1] ?? "";
        const literal = (/<d:literal>([^<]*)<\/d:literal>/.exec(xml)?.[1] ?? "").replace(/&amp;/g, "&");
        const limit = Number(/<d:nresults>(\d+)<\/d:nresults>/.exec(xml)?.[1] ?? 100);
        const needle = literal.replace(/^%|%$/g, "").replace(/\\(.)/g, "$1").toLowerCase();
        const prefix = scope.replace(/\/+$/, "");
        const hits = [...files.entries()]
          .filter(([path]) => path && (prefix === "" || path === prefix || path.startsWith(`${prefix}/`)))
          .filter(([path]) => path.split("/").pop()!.toLowerCase().includes(needle))
          .slice(0, limit);
        return send(207, multistatus(hits.map(([path, node]) => propResponse(path, node))), { "content-type": "application/xml" });
      }

      const calendarRoot = `/remote.php/dav/calendars/${NC_USER}/`;
      if (url.pathname.startsWith(calendarRoot)) {
        if (state.calendarsBroken) return send(500);
        const [uri, event] = url.pathname.slice(calendarRoot.length).split("/").map(decodeURIComponent);
        const xml = { "content-type": "application/xml; charset=utf-8" };
        const answer = (path: string, prop: string) => `<d:response><d:href>${escapeXml(path)}</d:href><d:propstat><d:prop>${prop}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        const wrap = (parts: string[]) =>
          multistatus(parts).replace("<d:multistatus ", '<d:multistatus xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" ');
        if (request.method === "PROPFIND" && !uri) {
          const parts = [...state.calendars].map(([name, calendar]) => {
            const type = calendar.type ?? "calendar";
            const kind = { calendar: "<cal:calendar/>", subscribed: "<cs:subscribed/>", deleted: "<cal:calendar/><nc:deleted-calendar/>" }[type];
            return answer(
              `${calendarRoot}${encodeURIComponent(name)}/`,
              `<d:displayname>${escapeXml(calendar.name)}</d:displayname><d:resourcetype><d:collection/>${kind}</d:resourcetype>
<d:current-user-privilege-set><d:privilege><d:read/></d:privilege>${calendar.writable ? "<d:privilege><d:bind/></d:privilege>" : "<d:privilege><d:write-properties/></d:privilege>"}</d:current-user-privilege-set>
<cal:supported-calendar-component-set>${(calendar.components ?? ["VEVENT", "VTODO"]).map((entry) => `<cal:comp name="${entry}"/>`).join("")}</cal:supported-calendar-component-set>
<oc:owner-principal>principals/users/${calendar.owner ?? NC_USER}</oc:owner-principal>${calendar.published ? "<cs:publish-url><d:href>https://x.test/p</d:href></cs:publish-url>" : ""}`,
            );
          });
          return send(207, wrap([answer(calendarRoot, "<d:resourcetype><d:collection/></d:resourcetype>"), ...parts, answer(`${calendarRoot}inbox/`, "<d:resourcetype><d:collection/><cal:schedule-inbox/></d:resourcetype>")]), xml);
        }
        if (request.method === "PROPFIND" && uri === "trashbin") {
          return send(207, wrap([answer(url.pathname, `<n:trash-bin-retention-duration xmlns:n="http://nextcloud.com/ns">${state.calendarTrash ? 2592000 : 0}</n:trash-bin-retention-duration>`)]), xml);
        }
        const calendar = state.calendars.get(uri ?? "");
        const icsOf = (instances: FakeInstance[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...instances.flatMap((hit) => ["BEGIN:VEVENT", ...hit.lines, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
        const eventEtag = (instances: FakeInstance[]) => createHash("md5").update(icsOf(instances)).digest("hex");
        if (!calendar) return send(404);
        if (request.method === "REPORT") {
          const query = body.toString("utf8");
          const range = /<c:expand start="([^"]+)" end="([^"]+)"/.exec(query);
          if (!range) return send(400);
          const only = /<d:href>([^<]+)<\/d:href>/.exec(query)?.[1];
          const parts: string[] = [];
          for (const [file, instances] of calendar.events) {
            if (only && decodeURIComponent(only.split("/").pop()!) !== file) continue;
            const hits = instances.filter((instance) => instance.start < range[2]! && instance.end > range[1]!);
            if (!hits.length) continue;
            parts.push(answer(`${calendarRoot}${encodeURIComponent(uri!)}/${encodeURIComponent(file)}`, `<d:getetag>&quot;${eventEtag(instances)}&quot;</d:getetag><cal:calendar-data>${escapeXml(icsOf(hits)).replace(/\r/g, "&#13;")}</cal:calendar-data>`));
          }
          return send(207, wrap(parts), xml);
        }
        const stored = event ? calendar.events.get(event) : undefined;
        if (request.method === "GET" && event) {
          return stored ? send(200, icsOf(stored), { "content-type": "text/calendar", etag: `"${eventEtag(stored)}"` }) : send(404);
        }
        const ifMatch = request.headers["if-match"];
        if (ifMatch !== undefined && (!stored || ifMatch !== `"${eventEtag(stored)}"`)) return send(412);
        if (request.method === "DELETE" && event && stored) {
          calendar.events.delete(event);
          if (state.calendarTrash) state.deletedEvents.push(event);
          return send(204);
        }
        if (request.method === "PUT" && event) {
          if (!calendar.writable) return send(404);
          if (calendar.events.has(event) && request.headers["if-none-match"] === "*") return send(412);
          const lines = body.toString("utf8").replace(/\r\n[ \t]/g, "").split("\r\n");
          const inner = lines.slice(lines.indexOf("BEGIN:VEVENT") + 1, lines.lastIndexOf("END:VEVENT"));
          const time = (name: string) => {
            const value = inner.find((line) => line.startsWith(name))!.split(":").pop()!;
            return value.length === 8 ? `${value}T000000Z` : value;
          };
          // Zeiten mit Zeitzone rechnet der Nachbau nicht um: Sie sind unverändert, also gilt die bisherige Zeit.
          const at = (name: "DTSTART" | "DTEND", before?: string) => (before && inner.some((line) => line.startsWith(`${name};TZID=`)) ? before : time(name));
          calendar.events.set(event, [{ start: at("DTSTART", stored?.[0]?.start), end: at("DTEND", stored?.[0]?.end), lines: inner }]);
          return send(201);
        }
        return send(405);
      }

      if (!url.pathname.startsWith(root) && `${url.pathname}/` !== root) return send(404, "Not found");
      const path = decodeURIComponent(url.pathname.slice(root.length)).replace(/\/+$/, "");
      const node = files.get(path);

      switch (request.method) {
        case "PROPFIND": {
          if (!node) return send(404);
          const depth = request.headers.depth ?? "1";
          const withShares = body.toString("utf8").includes("<oc:share-types/>");
          const parts = [propResponse(path, node, withShares)];
          if (node.dir && depth !== "0") for (const [childPath, childNode] of childrenOf(path)) parts.push(propResponse(childPath, childNode, withShares));
          return send(207, multistatus(parts), { "content-type": "application/xml; charset=utf-8" });
        }
        case "GET": {
          if (!node || node.dir) return send(404);
          return send(200, node.content ?? "", {
            "content-type": node.contentType ?? "application/octet-stream",
            "content-length": String(node.content?.length ?? 0),
            etag: `"${node.etag}"`,
          });
        }
        case "MKCOL": {
          if (node) return send(405);
          if (!files.get(parentOf(path))?.dir) return send(409);
          files.set(path, nodeOf({ dir: true, permissions: "RGDNVCK", modified: tick() }));
          return send(201);
        }
        case "PUT": {
          if (node && request.headers["if-none-match"] === "*") return send(412);
          const ifMatch = request.headers["if-match"];
          if (ifMatch !== undefined && (!node || ifMatch !== `"${node.etag}"`)) return send(412);
          if (node && state.locked.has(path)) return send(423);
          if (node && node.permissions && !node.permissions.includes("W")) return send(403);
          if (!files.get(parentOf(path))?.dir) return send(409);
          const versions = node && state.capabilities.versioning ? [...node.versions, node.content ?? Buffer.alloc(0)] : [];
          const next = nodeOf({
            dir: false,
            permissions: node?.permissions ?? "RGDNVW",
            content: body,
            contentType: String(request.headers["content-type"] ?? "application/octet-stream"),
            fileId: node?.fileId ?? nextId++,
            modified: tick(),
            versions,
          });
          files.set(path, next);
          return send(node ? 204 : 201, "", { etag: `"${next.etag}"` });
        }
        case "MOVE": {
          if (!node) return send(404);
          const destination = decodeURIComponent(new URL(String(request.headers.destination ?? "")).pathname.slice(root.length)).replace(/\/+$/, "");
          if (under(path).some((candidate) => state.locked.has(candidate))) return send(423);
          if (node.permissions && !node.permissions.includes("V")) return send(403);
          if (files.has(destination)) return send(request.headers.overwrite === "F" ? 412 : 501);
          if (!files.get(parentOf(destination))?.dir) return send(409);
          // Aus einer Freigabe in einen eigenen Ordner verschoben, gehört es danach dem Konto (kein S mehr).
          const ownTarget = !/S/.test(files.get(parentOf(destination))!.permissions);
          for (const candidate of under(path)) {
            const moved = files.get(candidate)!;
            files.delete(candidate);
            files.set(`${destination}${candidate.slice(path.length)}`, ownTarget ? { ...moved, permissions: moved.permissions.replace("S", "") } : moved);
          }
          return send(201);
        }
        case "DELETE": {
          if (!node) return send(404);
          if (under(path).some((candidate) => state.locked.has(candidate))) return send(423);
          if (node.permissions && !node.permissions.includes("D")) return send(403);
          for (const candidate of under(path)) {
            if (state.capabilities.undelete) state.trash.push({ path: candidate, node: files.get(candidate)! });
            files.delete(candidate);
          }
          return send(204);
        }
        default:
          return send(405);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    requests,
    add,
    edit,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
