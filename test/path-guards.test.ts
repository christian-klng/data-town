import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { isHidden } from "../src/connectors/types.js";
import { migrate } from "../src/db/migrate.js";
import { mcpAreaLevel, resolveAreaLimit } from "../src/mcp/limits.js";
import { propagateClassification } from "../src/sources/sources.js";
import { buildServer } from "../src/web/server.js";
import { fetchVia, startFakeGitHub, TEST_APP_ID, TEST_PRIVATE_KEY, type FakeGitHub } from "./fake-github.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";
import { customAccessByDefault, resetDatabase, testDb, testDeps } from "./helpers.js";
import { connectMcp } from "./mcp-client.js";

/**
 * Geprüft wird genau das, worauf danach zugegriffen wird: Andere Schreibweisen eines Pfads oder Branches (`../`, `./`,
 * `main/`, Groß- und Kleinschreibung) umgehen keine Rechte, und Sperren gelten in jeder Tiefe.
 */

const sql = testDb();
let github: FakeGitHub;
let cloud: FakeNextcloud;
let app: ReturnType<typeof buildServer>;
let base = "";
let client: Client;
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${key}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, cookie: people[who]!.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  expect(response.status, `${method} ${path}: ${JSON.stringify(json)}`).toBe(200);
  return json;
}

/** Legt eine Quelle mit ⚡ an und liefert die Objekte nach Namen. */
async function source(kind: string, body: Record<string, unknown>): Promise<Record<string, string>> {
  const created = await api("anna", "POST", `/api/admin/sources/${kind}`, { ...body, accessLevel: "draft" });
  const { id } = created.source as { id: string };
  await api("anna", "PUT", `/api/admin/sources/${id}/access`, { level: "execute" });
  await api("paula", "POST", `/api/admin/sources/${id}/access/approve`);
  const rows = await sql<{ id: string; name: string }[]>`select id, name from source_objects where source_id = ${id}`;
  return Object.fromEntries(rows.map((row) => [row.name, row.id]));
}

const classify = (id: string | undefined, classification: string) => api("anna", "POST", "/api/admin/objects/classify", { ids: [id], classification });
const grant = (id: string | undefined, level: string) => api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: id, level });

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return { error: result.isError === true, text: JSON.stringify(result.content) };
}

beforeAll(async () => {
  github = await startFakeGitHub();
  github.state.permissions = { metadata: "read", contents: "write", issues: "write", pull_requests: "write" };
  cloud = await startFakeNextcloud();
  const dir = { dir: true, permissions: "RGDNVCK" };
  const file = (content: string) => ({ content, contentType: "text/markdown", permissions: "RGDNVW" });
  cloud.add("Vertrieb", dir);
  cloud.add("Vertrieb/Plan.md", file("Plan"));
  cloud.add("Vertrieb/Angebote", dir);
  cloud.add("Vertrieb/Angebote/A.md", file("Angebot"));
  cloud.add("Vertrieb/geheim", dir);
  cloud.add("Vertrieb/geheim/Offen.md", file("OFFEN"));
  cloud.add("Vertrieb/Geheim", dir);
  cloud.add("Vertrieb/Geheim/Gehalt.md", file("GEHALT"));
  cloud.add("Vertrieb/Bücher", dir);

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
  await person("paula", "pruefer");
  await person("ben", "mitarbeiter");

  const repos = await source("github", { name: "GitHub", appId: TEST_APP_ID, privateKey: TEST_PRIVATE_KEY });
  await classify(repos["acme/website"], "internal");
  await classify(repos["acme/gehaelter"], "blocked");
  await grant(repos["acme/website"], "execute");

  const folders = await source("nextcloud", { name: "Cloud", url: cloud.url, user: NC_USER, appPassword: NC_APP_PASSWORD });
  await classify(folders.Vertrieb, "internal");
  await classify(folders["Vertrieb/Geheim"], "blocked");
  await classify(folders["Vertrieb/Bücher"], "blocked");
  await grant(folders.Vertrieb, "execute");
  await grant(folders["Vertrieb/Angebote"], "read");

  const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: "Claude", template: "read_draft_execute" });
  const mcpId = (mcp.mcp as { id: string }).id;
  await api("paula", "POST", `/api/admin/mcps/${mcpId}/approve`);
  ({ client } = await connectMcp(new URL(`${base}/mcp/${mcpId}`), async (requestId) => {
    const decision = await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true });
    return decision.redirectTo as string;
  }));
});

afterAll(async () => {
  await app.close();
  await github.close();
  await cloud.close();
  await sql.end();
});

beforeEach(() => {
  github.requests.length = 0;
  github.writes.length = 0;
  cloud.requests.length = 0;
});

describe("Pfade und Branches: geprüft wird, worauf zugegriffen wird", () => {
  it("GitHub: ein Dateipfad führt nie aus dem freigegebenen Repo hinaus", async () => {
    for (const path of ["../../gehaelter/contents", "x/../../../gehaelter/contents/", "./README.md"]) {
      for (const tool of ["github_list_files", "github_read_file"]) {
        const result = await call(tool, { repo: "acme/website", path });
        expect(result.error, `${tool} ${path}`).toBe(true);
        expect(result.text).toContain("Ungültiger Pfad");
      }
    }
    expect(github.requests).toEqual([]);
    expect((await call("github_read_file", { repo: "acme/website", path: "/README.md" })).text).toContain("Hallo Welt");
  });

  it("GitHub: andere Schreibweisen des Standard-Branches umgehen ⚡ nicht, Tags und Releases bleiben unerreichbar", async () => {
    const files = [{ path: "a.txt", content: "x" }];
    for (const branch of ["main/", "/main", "./main", "x/../main", "../tags/v1", "../../../releases/7", "main"]) {
      expect((await call("github_push_files", { repo: "acme/website", branch, message: "m", files })).error, `push ${branch}`).toBe(true);
      expect((await call("github_delete_branch", { repo: "acme/website", branch })).error, `delete ${branch}`).toBe(true);
    }
    expect(github.writes).toEqual([]);
    expect((await call("github_push_files", { repo: "acme/website", branch: "feature/logo", message: "m", files })).error).toBe(false);
    expect(github.writes.at(-1)).toMatchObject({ method: "PATCH", path: "/repos/acme/website/git/refs/heads/feature/logo" });
  });

  it("Nextcloud: ./ und // umgehen das Recht eines Unterordners nicht, auch nicht am Ziel", async () => {
    for (const folder of ["Vertrieb/Angebote", "Vertrieb/./Angebote", "Vertrieb//Angebote", "./Vertrieb/Angebote/."]) {
      expect((await call("nextcloud_write_file", { folder, name: "neu.md", content: "x" })).error, folder).toBe(true);
      expect((await call("nextcloud_delete", { path: `${folder}/A.md` })).error, folder).toBe(true);
      expect((await call("nextcloud_move", { path: "Vertrieb/Plan.md", to_folder: folder })).error, folder).toBe(true);
    }
    expect((await call("nextcloud_read_file", { path: "Vertrieb/x/../Plan.md" })).error).toBe(true);
    expect(cloud.requests.filter((request) => /^(PUT|DELETE|MOVE|MKCOL)/.test(request))).toEqual([]);
    // Erlaubtes geht weiter, auch in anderer Schreibweise.
    expect((await call("nextcloud_read_file", { path: "Vertrieb/./Angebote/A.md" })).text).toContain("Angebot");
    expect((await call("nextcloud_write_file", { folder: "/Vertrieb/", name: "neu.md", content: "x" })).error).toBe(false);
  });

  it("Nextcloud: Geheim und geheim sind zwei Ordner mit eigenen Rechten", async () => {
    const blocked = await call("nextcloud_read_file", { path: "Vertrieb/Geheim/Gehalt.md" });
    expect(blocked.error).toBe(true);
    // Keine passende Schreibweise: nicht raten, auch nicht über den Elternordner.
    for (const path of ["Vertrieb/GEHEIM/Gehalt.md", "vertrieb/Geheim/Gehalt.md", "Vertrieb\\Geheim\\Gehalt.md", "Vertrieb/Geheim\\Gehalt.md", "Vertrieb/Bücher".normalize("NFD")]) {
      expect((await call("nextcloud_read_file", { path })).error, path).toBe(true);
      expect((await call("nextcloud_list_files", { path })).error, path).toBe(true);
    }
    expect(cloud.requests).toEqual([]);

    expect((await call("nextcloud_read_file", { path: "Vertrieb/geheim/Offen.md" })).text).toContain("OFFEN");
    const listing = await call("nextcloud_list_files", { path: "Vertrieb" });
    expect(listing.text).toContain("Vertrieb/geheim/");
    expect(listing.text).not.toContain("Geheim");
    const search = await call("nextcloud_search", { query: ".md" });
    expect(search.text).toContain("Offen.md");
    expect(search.text).not.toContain("Gehalt.md");

    // Unabhängig von der Reihenfolge der bekannten Objekte.
    const known = [{ name: "V/geheim", readable: true }, { name: "V/Geheim", readable: false }, { name: "V", readable: true }];
    for (const knownObjects of [known, [...known].reverse()]) {
      expect(isHidden({ knownObjects }, "V/Geheim/a")).toBe(true);
      expect(isHidden({ knownObjects }, "V/geheim/a")).toBe(false);
      expect(isHidden({ knownObjects }, "V/GEHEIM/a")).toBe(true);
      // Gelöscht und neu angelegt: Der verschwundene Eintrag verdeckt den neuen nicht.
      expect(isHidden({ knownObjects: [{ name: "V/geheim", readable: false }, ...knownObjects] }, "V/geheim/a")).toBe(false);
    }
  });

  it("Sperren gelten in jeder Tiefe, ein Kreis im Baum gibt nichts frei", async () => {
    const parents = new Map<string, string | null>([["0", null]]);
    for (let level = 1; level <= 200; level += 1) parents.set(String(level), String(level - 1));
    const rows = new Map([["0", { maxLevel: "read" as const, disabledActions: ["mail.read"] }]]);
    for (const id of ["59", "60", "200"]) {
      expect(resolveAreaLimit(id, parents, rows, "execute"), id).toMatchObject({ level: "read", disabledActions: ["mail.read"] });
      expect(mcpAreaLevel(id, parents, { "0": "none" }), id).toBeNull();
    }
    expect(resolveAreaLimit("200", parents, new Map(), "execute")).toMatchObject({ level: "execute", inheritedFrom: "source" });
    const circle = new Map([["a", "b"], ["b", "a"]]);
    expect(resolveAreaLimit("a", circle, new Map(), "execute").level).toBeNull();
    expect(mcpAreaLevel("a", circle, {})).toBeNull();

    // Auch 🔴 vererbt sich bis ganz nach unten.
    const [{ id: sourceId }] = (await sql<{ id: string }[]>`select id from sources where kind = 'nextcloud'`) as unknown as [{ id: string }];
    let parent: string | null = null;
    for (let level = 0; level <= 70; level += 1) {
      const [row]: { id: string }[] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name, metadata, classification, parent_id, classification_inherited)
        values (${sourceId}, ${`tief-${level}`}, 'folder', ${`tief-${level}`}, '{}', ${level === 0 ? "blocked" : "internal"}, ${parent}, ${level > 0})
        returning id`;
      parent = row!.id;
    }
    await propagateClassification(sql, sourceId);
    const [open] = await sql<{ count: number }[]>`select count(*)::int as count from source_objects where external_id like 'tief-%' and classification <> 'blocked'`;
    expect(open!.count).toBe(0);
  });
});
