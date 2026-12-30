import net from "node:net";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { htmlToText as providerHtmlToText } from "../src/connectors/http.js";
import { htmlToText } from "../src/connectors/imap/mime.js";
import { migrate } from "../src/db/migrate.js";
import { redirectUriMatches } from "../src/oauth/oauth.js";
import { buildServer } from "../src/web/server.js";
import { fetchVia, startFakeGitHub, TEST_APP_ID, TEST_PRIVATE_KEY, type FakeGitHub } from "./fake-github.js";
import { folder, mail, startFakeImap, type FakeImap } from "./fake-imap.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";
import { connectMcp } from "./mcp-client.js";

/** Funde aus dem Sicherheits-Scan vom 30.12.2026: je Fund ein Test. */

const sql = testDb();
let github: FakeGitHub;
let cloud: FakeNextcloud;
let imap: FakeImap;
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};
const sources: Record<string, string> = {};
let folders: Record<string, string> = {};

async function person(key: string, role: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${key}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function request(who: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, cookie: people[who]!.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const result = await request(who, method, path, body);
  expect(result.status, `${method} ${path}: ${JSON.stringify(result.json)}`).toBe(200);
  return result.json;
}

async function source(kind: string, body: Record<string, unknown>): Promise<Record<string, string>> {
  const { id } = (await api("anna", "POST", `/api/admin/sources/${kind}`, { ...body, accessLevel: "draft" })).source as { id: string };
  sources[kind] = id;
  await api("anna", "PUT", `/api/admin/sources/${id}/access`, { level: "execute" });
  await api("bert", "POST", `/api/admin/sources/${id}/access/approve`);
  const rows = await sql<{ id: string; name: string }[]>`select id, name from source_objects where source_id = ${id}`;
  return Object.fromEntries(rows.map((row) => [row.name, row.id]));
}

const classify = (id: string | undefined, classification: string) => api("anna", "POST", "/api/admin/objects/classify", { ids: [id], classification });
const grant = (id: string | undefined, level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: id, level });

/** MCP für Ben mit ⚡, von Anna angelegt und von Bert freigegeben. */
async function approvedMcp(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { mcp } = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name, template: "read_draft_execute", ...extra });
  await api("bert", "POST", `/api/admin/mcps/${mcp.id}/approve`);
  return mcp.id as string;
}

/** Verbindet Ben mit dem MCP. */
async function connect(mcpId: string) {
  const { client }: { client: Client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
    return (await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true })).redirectTo as string;
  });
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: JSON.stringify(result.content) };
  };
}

beforeAll(async () => {
  imap = await startFakeImap();
  const message = (subject: string, body: string) => ({ raw: mail({ from: "max@kunde.test", to: "ben@firma.test", subject, body, attachment: { name: "a.txt", type: "text/plain", content: "ANHANG" } }) });
  imap.state.mailboxes.set("ben@firma.test", {
    folders: new Map([
      ["INBOX", folder("\\Inbox", [message("BETREFF", "INHALT")])],
      ["Projekte", folder(undefined, [message("Projekt", "Plan")])],
      ["Drafts", folder("\\Drafts")],
      ["Trash", folder("\\Trash")],
    ]),
  });
  github = await startFakeGitHub();
  github.state.permissions = { metadata: "read", contents: "write", issues: "write", pull_requests: "write" };
  cloud = await startFakeNextcloud();
  const dir = { dir: true, permissions: "RGDNVCK" };
  const file = (content: string) => ({ content, contentType: "text/markdown", permissions: "RGDNVW" });
  for (const name of ["Archiv", "Vertrieb", "Vertrieb/Personal", "Vertrieb/Angebote", "Team", "Team/Nur lesen", "Offen", "Offen/Notizen", "Offen/Notizen/Tief"]) cloud.add(name, dir);
  cloud.add("Vertrieb/Personal/Gehalt.md", file("GEHALT"));

  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = { ...testDeps(sql), fetch: fetchVia(github) };
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin");
  await person("bert", "admin");
  await person("ben", "mitarbeiter");

  await source("github", { name: "GitHub", appId: TEST_APP_ID, privateKey: TEST_PRIVATE_KEY });
  folders = await source("nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD });
  for (const name of ["Archiv", "Vertrieb", "Team", "Offen"]) {
    await classify(folders[name], "internal");
    await grant(folders[name], "execute");
  }
  await classify(folders["Vertrieb/Personal"], "blocked");
  await grant(folders["Team/Nur lesen"], "read");
});

afterAll(async () => {
  await app.close();
  await github.close();
  await cloud.close();
  await imap.close();
  await sql.end();
});

describe("Funde aus dem Sicherheits-Scan", () => {
  it("OAuth: Bei localhost darf nur der Port abweichen, nicht das Schema", async () => {
    const registered = "http://localhost/%0Aalert(1)//";
    for (const scheme of ["javascript", "https", "cursor"]) expect(redirectUriMatches(registered, `${scheme}://localhost/%0Aalert(1)//`), scheme).toBe(false);
    expect(redirectUriMatches("http://localhost/callback", "http://localhost:7777/callback")).toBe(true);

    const client = (await (
      await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [registered], client_name: "x" }) })
    ).json()) as { client_id: string };
    const params = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "javascript://localhost/%0Aalert(1)//",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    });
    const response = await fetch(`${base}/oauth/authorize?${params}`, { redirect: "manual" });
    expect(response.headers.get("location")).toBe(`${base}/oauth/fehler?grund=redirect_uri`);
  });

  it("HTML: Präparierter Inhalt blockiert den Prozess nicht", () => {
    const hostile = ["<script", "<style>", "<li", "<", "<br ", "</p", "<script></style>"];
    for (const convert of [htmlToText, providerHtmlToText]) {
      for (const part of hostile) {
        const started = performance.now();
        convert(part.repeat(Math.ceil(200_000 / part.length)));
        expect(performance.now() - started, part).toBeLessThan(1_000);
      }
      expect(convert('<p class="a">Hallo&nbsp;<b>Ben</b></p><p>1 &lt; 2<br/>Ende</p>')).toBe("Hallo Ben\n1 < 2\nEnde");
      expect(convert("Preis < 5 Euro")).toBe("Preis < 5 Euro");
    }
    expect(htmlToText("<STYLE>p{}</style><ul><li>Eins</li><li>Zwei</li></ul>İ<script>alert('<p>')</script>Schluss")).toBe("• Eins\n• Zwei\nİSchluss");
  });

  it("Nextcloud: Löschen und Verschieben eines Ordners verlangt das Recht auch darunter", async () => {
    const call = await connect(await approvedMcp("Claude"));
    cloud.requests.length = 0;
    // 🔴 darunter, und ein Unterordner nur mit 👁.
    for (const path of ["Vertrieb", "Team"]) {
      for (const result of [await call("nextcloud_delete", { path }), await call("nextcloud_move", { path, to_folder: "Archiv" })]) {
        expect(result.error, path).toBe(true);
        expect(result.text).not.toContain("Personal");
      }
    }
    expect(cloud.requests.filter((entry) => /^(DELETE|MOVE)/.test(entry))).toEqual([]);
    // Ohne Sperre darunter geht beides weiter, auch wenn der gesperrte Ordner inzwischen verschwunden ist.
    expect((await call("nextcloud_move", { path: "Offen/Notizen", to_folder: "Archiv" })).error).toBe(false);
    expect((await call("nextcloud_delete", { path: "Archiv/Notizen" })).error).toBe(false);
    expect((await call("nextcloud_delete", { path: "Vertrieb/Angebote" })).error).toBe(false);
    await sql`update source_objects set missing_since = now() where id = ${folders["Vertrieb/Personal"]!}`;
    expect((await call("nextcloud_delete", { path: "Vertrieb" })).error).toBe(false);
  });

  it("Mail: Ein Postfach steht für seinen Posteingang und hat dabei dessen Rechte", async () => {
    const { user: masterUser, password: masterPassword } = imap.state.master;
    const objects = await source("imap", { name: "Mail", host: "127.0.0.1", port: imap.port, security: "none", mode: "master", masterUser, masterPassword, testMailbox: "ben@firma.test" });
    const mailbox = "ben@firma.test";
    await classify(objects[mailbox], "personal");
    await classify(objects[`${mailbox}/INBOX`], "blocked");
    await grant(objects[mailbox], "execute");
    const call = await connect(await approvedMcp("Mail", { sourceIds: [sources.imap] }));
    imap.commands.length = 0;
    const attempts: [string, Record<string, unknown>][] = [
      ["mail_search", { folder: mailbox }],
      ["mail_read", { folder: mailbox, uid: 1 }],
      ["mail_read_attachment", { folder: mailbox, uid: 1, attachment: 1 }],
      ["mail_mark", { folder: mailbox, uids: [1], seen: true }],
      ["mail_move", { folder: mailbox, uids: [1], targetFolder: `${mailbox}/Projekte` }],
      ["mail_move", { folder: `${mailbox}/Projekte`, uids: [1], targetFolder: mailbox }],
      ["mail_delete", { folder: mailbox, uids: [1] }],
      ["mail_save_draft", { mailbox, body: "x", replyToFolder: mailbox, replyToUid: 1 }],
    ];
    for (const [name, args] of attempts) {
      const result = await call(name, args);
      expect(result.error, name).toBe(true);
      expect(result.text, name).toContain("Nicht gefunden");
      expect(result.text, name).not.toMatch(/BETREFF|INHALT|ANHANG/);
    }
    expect(imap.commands).toEqual([]);
    // Der Rest des Postfachs bleibt erreichbar.
    expect((await call("mail_read", { folder: `${mailbox}/Projekte`, uid: 1 })).text).toContain("Plan");
    expect((await call("mail_save_draft", { mailbox, to: ["max@kunde.test"], subject: "Hallo", body: "x" })).error).toBe(false);

    // Freigegeben gilt die Kurzform wieder, mit den Rechten des Posteingangs.
    await classify(objects[`${mailbox}/INBOX`], "personal");
    expect((await call("mail_read", { folder: mailbox, uid: 1 })).text).toContain("INHALT");
    await grant(objects[`${mailbox}/INBOX`], "read");
    expect((await call("mail_search", { folder: mailbox })).text).toContain("BETREFF");
    expect((await call("mail_delete", { folder: mailbox, uids: [1] })).error).toBe(true);
  });

  it("Vier Augen: Wer das Wiedereinschalten anfragt, gibt es nicht selbst frei", async () => {
    const id = await approvedMcp("Wieder an");
    await api("anna", "PATCH", `/api/admin/mcps/${id}`, { status: "disabled" });
    expect((await api("bert", "PATCH", `/api/admin/mcps/${id}`, { status: "active" })).mcp.status).toBe("pending");
    expect((await request("bert", "POST", `/api/admin/mcps/${id}/approve`)).status).toBe(403);
    // Anna hat den MCP angelegt, diese Anfrage aber nicht gestellt.
    expect((await api("anna", "POST", `/api/admin/mcps/${id}/approve`)).mcp.status).toBe("active");

    // Wartet beides, zählt auch beides.
    await api("anna", "PATCH", `/api/admin/mcps/${id}`, { template: "read_only" });
    await api("anna", "PATCH", `/api/admin/mcps/${id}`, { status: "disabled" });
    await sql`update mcps set template = 'read_draft_execute' where id = ${id}`;
    await api("bert", "PATCH", `/api/admin/mcps/${id}`, { status: "active" });
    await sql`update mcps set pending_change = ${sql.json({ template: "read_draft_execute", customActions: [], sourceIds: null, objectLevels: {} })}, pending_change_by = ${people.anna!.id} where id = ${id}`;
    for (const who of ["anna", "bert"]) expect((await request(who, "POST", `/api/admin/mcps/${id}/approve`)).status, who).toBe(403);
  });

  it("Vier Augen: Eine zusätzliche Quelle mit ⚡ wartet auf die Freigabe", async () => {
    for (const next of [null, [sources.github, sources.nextcloud]]) {
      const id = await approvedMcp("Eine Quelle", { sourceIds: [sources.github] });
      const { mcp } = await api("bert", "PATCH", `/api/admin/mcps/${id}`, { sourceIds: next });
      expect(mcp).toMatchObject({ sourceIds: [sources.github], pendingChangeBy: people.bert!.id });
    }
    // Ohne ⚡ bleibt es bei der Freigabe durch den Admin selbst.
    const { mcp: reading } = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Liest", template: "read_only", sourceIds: [sources.github] });
    expect((await api("bert", "PATCH", `/api/admin/mcps/${reading.id}`, { sourceIds: null })).mcp).toMatchObject({ sourceIds: null, pendingChange: null });
  });

  it("SMTP: Das gespeicherte Passwort geht nie an einen anderen Server", async () => {
    const seen: string[] = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.write("220 test\r\n");
      socket.on("data", (data) => {
        for (const line of data.toString().split("\r\n").filter(Boolean)) {
          seen.push(line);
          if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
          else if (/^AUTH/i.test(line)) socket.write("235 ok\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const settings = { host: "127.0.0.1", port, security: "none", user: "data-town", fromAddress: "dt@firma.test", fromName: "Data Town" };
    const save = (body: Record<string, unknown>) => request("anna", "PUT", "/api/admin/notifications/email", body);
    try {
      expect((await save({ ...settings, password: "altes-geheimnis" })).status).toBe(200);
      seen.length = 0;
      for (const change of [{ host: "localhost" }, { port: port + 1 }, { security: "starttls" }, { user: "jemand" }]) {
        const result = await save({ ...settings, ...change });
        expect(result.status, JSON.stringify(change)).toBe(400);
        expect(result.json.message).toContain("Passwort");
      }
      expect(seen).toEqual([]);
      // Andere Felder ändern geht ohne neue Eingabe, ein anderer Server mit neuem Passwort auch.
      expect((await save({ ...settings, fromName: "Neu" })).status).toBe(200);
      expect(seen.some((line) => line.startsWith("AUTH"))).toBe(true);
      expect((await save({ ...settings, host: "localhost", password: "neues-geheimnis" })).status).toBe(200);
    } finally {
      server.close();
    }
  });
});
