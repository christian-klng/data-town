import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Nachgebaute Nextcloud für Tests: WebDAV (PROPFIND, GET, PUT, MKCOL, SEARCH), status.php und die OCS-Nutzerdaten.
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
}

export interface FakeNextcloud {
  url: string;
  state: {
    /** Pfad ohne führenden Schrägstrich → Eintrag. "" ist die oberste Ebene des technischen Nutzers. */
    files: Map<string, FakeNode>;
    groups: string[];
    maintenance: boolean;
  };
  /** Methode und Pfad aller Anfragen. */
  requests: string[];
  add(path: string, node: Omit<Partial<FakeNode>, "content"> & { content?: string }): void;
  close(): Promise<void>;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function startFakeNextcloud(): Promise<FakeNextcloud> {
  let nextId = 100;
  const files = new Map<string, FakeNode>([["", { dir: true, permissions: "RGDNVCK", fileId: nextId++ }]]);
  const state: FakeNextcloud["state"] = { files, groups: ["mitarbeitende"], maintenance: false };
  const requests: string[] = [];

  const add: FakeNextcloud["add"] = (path, node) => {
    const parts = path.split("/").filter(Boolean);
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join("/");
      if (!files.has(parent)) files.set(parent, { dir: true, permissions: node.permissions ?? "SRGDNV", fileId: nextId++ });
    }
    files.set(parts.join("/"), {
      dir: node.dir ?? node.content === undefined,
      permissions: node.permissions ?? "SRGDNV",
      content: node.content === undefined ? undefined : Buffer.from(node.content),
      contentType: node.contentType ?? (node.content === undefined ? undefined : "text/plain"),
      fileId: node.fileId ?? nextId++,
    });
  };

  const root = `/remote.php/dav/files/${NC_USER}/`;
  const href = (path: string, node: FakeNode) =>
    `${root}${path
      .split("/")
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join("/")}${node.dir && path ? "/" : ""}`;

  const propResponse = (path: string, node: FakeNode) => `<d:response>
<d:href>${escapeXml(href(path, node))}</d:href>
<d:propstat><d:prop>
<d:resourcetype>${node.dir ? "<d:collection/>" : ""}</d:resourcetype>
${node.dir ? "" : `<d:getcontentlength>${node.content?.length ?? 0}</d:getcontentlength><d:getcontenttype>${escapeXml(node.contentType ?? "application/octet-stream")}</d:getcontenttype>`}
<d:getlastmodified>Tue, 01 Dec 2026 09:00:00 GMT</d:getlastmodified>
<oc:permissions>${node.permissions}</oc:permissions>
<oc:fileid>${node.fileId}</oc:fileid>
<oc:size>${node.content?.length ?? 0}</oc:size>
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
      const send = (status: number, text = "", headers: Record<string, string> = {}) => {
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

      if (!url.pathname.startsWith(root) && `${url.pathname}/` !== root) return send(404, "Not found");
      const path = decodeURIComponent(url.pathname.slice(root.length)).replace(/\/+$/, "");
      const node = files.get(path);

      switch (request.method) {
        case "PROPFIND": {
          if (!node) return send(404);
          const depth = request.headers.depth ?? "1";
          const parts = [propResponse(path, node)];
          if (node.dir && depth !== "0") for (const [childPath, childNode] of childrenOf(path)) parts.push(propResponse(childPath, childNode));
          return send(207, multistatus(parts), { "content-type": "application/xml; charset=utf-8" });
        }
        case "GET": {
          if (!node || node.dir) return send(404);
          return send(200, node.content?.toString("utf8") ?? "", { "content-type": node.contentType ?? "application/octet-stream", "content-length": String(node.content?.length ?? 0) });
        }
        case "MKCOL": {
          if (node) return send(405);
          const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          if (!files.get(parent)?.dir) return send(409);
          files.set(path, { dir: true, permissions: "RGDNVCK", fileId: nextId++ });
          return send(201);
        }
        case "PUT": {
          if (node && request.headers["if-none-match"] === "*") return send(412);
          const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          if (!files.get(parent)?.dir) return send(409);
          files.set(path, { dir: false, permissions: "RGDNVW", content: body, contentType: String(request.headers["content-type"] ?? "application/octet-stream"), fileId: node?.fileId ?? nextId++ });
          return send(node ? 204 : 201);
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
