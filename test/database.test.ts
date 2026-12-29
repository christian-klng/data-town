import { X509Certificate } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { withDatabase } from "../src/connectors/database/index.js";
import { grantsWrite } from "../src/connectors/database/mysql.js";
import { openPostgres } from "../src/connectors/database/postgresql.js";
import { SUPABASE_CA } from "../src/connectors/database/supabase.js";
import type { DatabaseConfig } from "../src/connectors/database/types.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { connectMcp } from "./mcp-client.js";
import { customAccessByDefault, resetDatabase, TEST_DATABASE_URL, testDb, testDeps } from "./helpers.js";
import { available, DB_PASSWORD, ENGINES, type DatabaseEngine, prepare, startTlsProxy, TARGETS } from "./test-databases.js";

/** M16 „Datenbank“: fünf Datenbanken, Ende-zu-Ende gegen echte Server und mit echtem MCP-Client. */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let base = "";
const people: Record<string, { id: string; cookie: string }> = {};
const running = Object.fromEntries(await Promise.all(ENGINES.map(async (engine) => [engine, await available(engine)]))) as Record<DatabaseEngine, boolean>;

async function person(key: string, role: "admin" | "mitarbeiter", name: string) {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash)
    values (${`${key}@firma.test`}, ${name}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function api(who: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { origin: base, cookie: people[who]!.cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}

const text = (result: Record<string, unknown>) => (result.content as { text: string }[]).map((entry) => entry.text).join("\n");
const setup = (engine: DatabaseEngine, change: object = {}) =>
  // Bei unbekannten Datenbanken gibt es keinen Port, das prüft der Server.
  api("anna", "POST", "/api/admin/sources/database", { engine, name: engine, host: "127.0.0.1", port: TARGETS[engine]?.port ?? 1, database: "dt_shop", user: "dt_leser", password: DB_PASSWORD, tls: false, ...change });

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  await customAccessByDefault(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", "Anna Admin");
  await person("ben", "mitarbeiter", "Ben Mitarbeiter");
  await Promise.all(ENGINES.filter((engine) => running[engine]).map(prepare));
}, 60_000);

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Anbinden", () => {
  it("verlangt Verschlüsselung oder Passwort und nur Admins", async () => {
    const none = await setup("postgresql", { password: "" });
    expect(none.status).toBe(400);
    expect(none.json.message).toContain("Ohne Verschlüsselung und ohne Passwort");
    expect((await setup("mongodb", { password: "", user: "" })).json.message).toContain("Ohne Verschlüsselung und ohne Passwort");
    expect((await setup("mysql", { user: "" })).json.message).toContain("Benutzer");
    expect((await setup("mysql", { port: null })).json.message).toContain("Port");
    expect((await setup("sqlite" as DatabaseEngine)).status).toBe(400);
    expect((await setup("mysql", { host: "db.firma.de/x?y" })).status).toBe(400);
    expect((await api("ben", "POST", "/api/admin/sources/database", {})).status).toBe(403);
    expect(await sql`select 1 from sources`).toHaveLength(0);
  });

  it("lehnt die eigene Datenbank von Data Town ab", async () => {
    const own = new URL(TEST_DATABASE_URL);
    // Auch unter anderer Schreibweise der Adresse.
    const result = await setup("postgresql", { host: "localhost", database: own.pathname.slice(1), user: own.username, password: decodeURIComponent(own.password) });
    expect(result.status).toBe(400);
    expect(result.json.message).toContain("eigene Datenbank von Data Town");
  });

  it("nennt den Grund, wenn der Server nicht antwortet", async () => {
    for (const engine of ENGINES) {
      const result = await setup(engine, { port: 1 });
      expect(result.status).toBe(400);
      expect(result.json.message, engine).toContain("lehnt die Verbindung ab");
    }
  }, 30_000);
});

describe("MySQL-Rechte", () => {
  it("erkennt Schreibrechte, ohne auf Namen hereinzufallen", () => {
    expect(grantsWrite(["GRANT USAGE ON *.* TO `a`@`%`", "GRANT SELECT, SHOW VIEW ON `update`.`delete` TO `a`@`%`", "GRANT SELECT (`insert`) ON `a`.`b` TO `a`@`%`"])).toBe(false);
    expect(grantsWrite(["GRANT SELECT, INSERT ON `a`.* TO `a`@`%`"])).toBe(true);
    expect(grantsWrite(["GRANT ALL PRIVILEGES ON *.* TO `a`@`%`"])).toBe(true);
    expect(grantsWrite(["GRANT SELECT ON `a`.* TO `a`@`%` WITH GRANT OPTION"])).toBe(true);
  });
});

for (const engine of ENGINES) {
  describe.skipIf(!running[engine])(engine, () => {
    const mongo = engine === "mongodb";
    const { table } = TARGETS[engine];
    let sourceId = "";
    let client: Client;
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name: `database_${name}`, arguments: args });
    /** Nummern der gelesenen Artikel. */
    const ids = async (filter: object[], more: object = {}) => {
      const result = await call("read_rows", { table: table("artikel"), columns: ["id"], filter, sort: [{ column: "id" }], ...more });
      expect(result.isError, text(result)).toBeFalsy();
      return [...text(result).matchAll(mongo ? /^\{"id":(\d+)\}$/gm : /^\| (\d+) \|$/gm)].map((match) => Number(match[1]));
    };

    it("lehnt falsches Passwort und unbekannte Datenbanken ab", async () => {
      const wrong = await setup(engine, { password: "falsch" });
      expect(wrong.status).toBe(400);
      expect(wrong.json.message).toContain("lehnt die Anmeldung ab");
      // MongoDB legt Datenbanken erst beim Schreiben an und kennt deshalb keine unbekannten.
      if (!mongo) expect((await setup(engine, { database: "gibtsnicht" })).status).toBe(400);
    });

    it("bindet an und zeigt nur lesbare Tabellen, alles ⬜", async () => {
      const created = await setup(engine);
      expect(created.status, created.json.message).toBe(200);
      expect(JSON.stringify(created.json)).not.toContain("leser_test_pw");
      sourceId = created.json.source.id;
      expect(created.json.source.healthChecks).toEqual([
        expect.objectContaining({ id: "access", status: "green" }),
        expect.objectContaining({ id: "encryption", status: "yellow" }),
        expect.objectContaining({ id: "permissions", status: "green" }),
      ]);
      const rows = await sql<{ name: string; kind: string; classification: string; parent_id: string | null }[]>`
        select name, kind, classification, parent_id from source_objects where source_id = ${sourceId}`;
      const names = rows.map((row) => row.name.replace(/\([0-9a-f]{6}\)$/, "(…)")).sort();
      expect(names).toEqual(
        (engine === "postgresql"
          ? ["dt_shop/lager", "dt_shop/lager/Regal-Fach", "dt_shop/public", "dt_shop/public/artikel", "dt_shop/public/artikel_ansicht", "dt_shop/public/Kunden", "dt_shop/public/kunden"]
          : ["dt_shop", "dt_shop/artikel", "dt_shop/artikel_ansicht", "dt_shop/kunden"]
        ).map((name) => (names.includes(name) ? name : `${name} (…)`)).sort(),
      );
      expect(new Set(rows.map((row) => row.classification))).toEqual(new Set(["unclassified"]));
      expect(rows.find((row) => row.name === table("artikel_ansicht"))).toMatchObject({ kind: "view" });
      expect(rows.find((row) => row.name === table("artikel"))!.parent_id).not.toBeNull();
      const city = await api("anna", "GET", "/api/city");
      expect(city.json.sources.find((entry: { id: string }) => entry.id === sourceId)).toMatchObject({ kind: "database", maxAccessLevel: "read", connection: expect.stringContaining("127.0.0.1 · Datenbank dt_shop") });
      expect((await api("anna", "PUT", `/api/admin/sources/${sourceId}/access-level`, { accessLevel: "draft" })).status).toBeGreaterThanOrEqual(400);
    });

    it("bietet nur freigegebene Tabellen an", async () => {
      const objects = await sql<{ id: string; name: string }[]>`select id, name from source_objects where source_id = ${sourceId}`;
      const id = (name: string) => objects.find((row) => row.name === name)!.id;
      const parent = table("artikel").replace(/\/artikel$/, "");
      await api("anna", "POST", "/api/admin/objects/classify", { ids: [id(parent)], classification: "internal" });
      await api("anna", "POST", "/api/admin/objects/classify", { ids: objects.filter((row) => /kunden/i.test(row.name)).map((row) => row.id), classification: "blocked" });
      expect((await api("anna", "PUT", "/api/admin/grants", { userId: people.ben!.id, objectId: id(parent), level: "read" })).status).toBe(200);
      const mcp = await api("anna", "POST", "/api/admin/mcps", { userId: people.ben!.id, name: `Claude ${engine}`, template: "read_draft" });
      ({ client } = await connectMcp(new URL(`${base}/mcp/${mcp.json.mcp.id}`), async (requestId) => (await api("ben", "POST", `/api/oauth/requests/${requestId}/decision`, { approve: true })).json.redirectTo as string));
      expect((await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("database_")).sort()).toEqual(["database_describe_table", "database_list_tables", "database_read_rows"]);
      const list = text(await call("list_tables"));
      expect(list).toContain(`Tabelle: ${table("artikel")}`);
      expect(list).toContain(`Ansicht: ${table("artikel_ansicht")}`);
      expect(list.toLowerCase()).not.toContain("kunden");
      for (const name of [table("kunden"), table("geheim"), "pg_catalog/pg_authid"]) {
        for (const tool of ["describe_table", "read_rows"]) {
          const result = await call(tool, { table: name });
          expect(result.isError).toBe(true);
          expect(text(result)).toContain("Nicht gefunden");
        }
      }
      expect(text(await call("read_rows", { table: parent }))).toContain("Bitte eine Tabelle angeben");
    });

    it("beschreibt Tabellen und liest Zeilen mit allen Zeichen", async () => {
      const columns = text(await call("describe_table", { table: table("artikel") }));
      for (const name of ["id", "name", "preis", "angelegt"]) expect(columns).toContain(`- ${name}: `);
      const rows = text(await call("read_rows", { table: table("artikel"), sort: [{ column: "id" }] }));
      expect(rows).toContain("Mutter 100%");
      expect(rows).toContain(mongo ? '"a|b\\nzweite Zeile"' : "a\\|b\\nzweite Zeile");
      expect(rows).toContain("O'Brien \\\\ Hammer");
      expect(rows).toContain("Säge");
      expect(rows).toContain("19.9");
      expect(rows).toContain(mongo ? "2026-03-05T08:00:00.000Z" : "2026-03-05 08:00:00");
      expect(rows).toContain("Zeilen 1 bis 4.");
      if (engine === "postgresql" || engine === "mysql" || engine === "mariadb") expect(rows).toContain("(binär, 3 Bytes)");
      expect(rows).toContain(`${"x".repeat(2_000)}…`);
      expect(rows).not.toContain("x".repeat(2_001));
      expect(text(await call("read_rows", { table: table("artikel_ansicht"), columns: ["name"], filter: [{ column: "id", operator: "=", value: 1 }] }))).toContain("Schraube");
    });

    it("filtert, sortiert und blättert", async () => {
      expect(await ids([{ column: "id", operator: "=", value: 2 }])).toEqual([2]);
      expect(await ids([{ column: "id", operator: "=", value: "2" }])).toEqual([2]);
      expect(await ids([{ column: "id", operator: "!=", value: 2 }])).toEqual([1, 3, 4]);
      expect(await ids([{ column: "preis", operator: ">=", value: "19.90" }])).toEqual([3, 4]);
      expect(await ids([{ column: "aktiv", operator: "=", value: true }, { column: "id", operator: ">", value: 1 }])).toEqual([2, 4]);
      expect(await ids([{ column: "aktiv", operator: "=", value: false }])).toEqual([3]);
      expect(await ids([{ column: "angelegt", operator: ">=", value: "2026-03-01" }])).toEqual([3, 4]);
      expect(await ids([{ column: "angelegt", operator: "<", value: "2026-02-05T08:00:00Z" }])).toEqual([1]);
      expect(await ids([{ column: "name", operator: "=", value: "O'Brien \\ Hammer" }])).toEqual([3]);
      expect(await ids([{ column: "name", operator: "contains", value: "SCHRAUB" }])).toEqual([1]);
      // Platzhalter sind gewöhnliche Zeichen.
      expect(await ids([{ column: "name", operator: "contains", value: "0%" }])).toEqual([2]);
      expect(await ids([{ column: "notiz", operator: "contains", value: "t_1" }])).toEqual([3]);
      expect(await ids([{ column: "notiz", operator: "contains", value: "a|b" }])).toEqual([2]);
      expect(await ids([{ column: "notiz", operator: "is_null" }])).toEqual([1]);
      expect(await ids([{ column: "notiz", operator: "not_null" }])).toEqual([2, 3, 4]);
      expect(await ids([], { sort: [{ column: "id", direction: "desc" }], limit: 2 })).toEqual([4, 3]);
      expect(await ids([], { limit: 2, offset: 2 })).toEqual([3, 4]);
      expect(text(await call("read_rows", { table: table("artikel"), limit: 1, sort: [{ column: "id" }] }))).toContain("weiter mit offset 1");
      expect(text(await call("read_rows", { table: table("artikel"), filter: [{ column: "id", operator: "=", value: 99 }] }))).toBe("Keine Ergebnisse.");
      if (mongo) {
        expect(await ids([{ column: "masse.laenge", operator: ">", value: 25 }])).toEqual([3, 4]);
        const first = /"_id":"([0-9a-f]{24})"/.exec(text(await call("read_rows", { table: table("artikel"), sort: [{ column: "id" }], limit: 1 })))![1];
        expect(await ids([{ column: "_id", operator: "=", value: first }])).toEqual([1]);
      }
    });

    it("lässt sich keine fremden Abfragen unterschieben", async () => {
      for (const value of ["' OR 1=1 --", "\\' OR 1=1 -- ", "1); DROP TABLE artikel; --", "`", "$1", "{p0:String}"]) expect(await ids([{ column: "name", operator: "=", value }]), value).toEqual([]);
      for (const column of ['id" from kunden --', "id` from kunden -- ", "id, (select name from kunden)", "$where", "name.$gt"]) {
        for (const args of [{ columns: [column] }, { sort: [{ column }] }, { filter: [{ column, operator: "=", value: 1 }] }]) {
          const result = await call("read_rows", { table: table("artikel"), ...args });
          expect(text(result)).not.toContain("Erika");
          if (!mongo || column.includes("$")) expect(result.isError, column).toBe(true);
        }
      }
      expect((await call("read_rows", { table: table("artikel"), filter: [{ column: "id", operator: "=", value: { $gt: 0 } }] })).isError).toBe(true);
      const mismatch = await call("read_rows", { table: table("artikel"), filter: [{ column: "id", operator: "=", value: "abc" }] });
      if (mongo) expect(text(mismatch)).toBe("Keine Ergebnisse.");
      else expect(text(mismatch)).toContain("passt nicht zum Typ");
      expect((await call("read_rows", { table: table("artikel"), filter: [{ column: "id", operator: "=" }] })).isError).toBe(true);
    });

    it("zählt Zeilen im Log, nennt aber keine Werte und Spalten", async () => {
      await call("read_rows", { table: table("artikel"), columns: ["name"], filter: [{ column: "name", operator: "contains", value: "schraube" }] });
      await call("read_rows", { table: table("artikel"), limit: 3 });
      const entries = (await listAudit(sql, { limit: 2 })).filter((entry) => entry.action === "mcp.tool_call");
      expect(entries.map((entry) => (entry.details as { results: number }).results).sort()).toEqual([1, 3]);
      expect(JSON.stringify(entries).toLowerCase()).not.toContain("schraube");
      expect(JSON.stringify(entries)).not.toContain("contains");
    });

    it("wird rot, wenn der Nutzer schreiben darf, und gibt gleichen Datenbanken eigene Namen", async () => {
      const second = await setup(engine, { user: "dt_schreiber", name: `${engine} Zwei` });
      expect(second.status).toBe(200);
      expect(second.json.source.healthStatus).toBe("red");
      expect(second.json.source.healthChecks.find((check: { id: string }) => check.id === "permissions").message).toContain("Mehr Rechte");
      const names = await sql<{ name: string }[]>`select name from source_objects where source_id = ${second.json.source.id}`;
      expect(names.every((row) => row.name.startsWith(`dt_shop (${engine} Zwei)`))).toBe(true);
      for (const id of [second.json.source.id, sourceId]) await sql`delete from sources where id = ${id}`;
    });

    it("verschlüsselt und prüft das Zertifikat", async () => {
      const proxy = engine === "mysql" || engine === "mariadb" ? null : await startTlsProxy(engine);
      try {
        const secure = { tls: true, port: proxy?.port ?? TARGETS[engine].port };
        const strict = await setup(engine, secure);
        expect(strict.status).toBe(400);
        expect(strict.json.message).toContain("Zertifikat der Datenbank ist nicht vertrauenswürdig");
        const config: DatabaseConfig = { engine, host: "127.0.0.1", ...secure, database: "dt_shop", user: "dt_leser", allowSelfSigned: true, root: "dt_shop" };
        expect(await withDatabase(config, { password: DB_PASSWORD }, async (session) => (await session.tables(100)).length)).toBeGreaterThan(2);
        // Nie still auf Klartext ausweichen.
        if (proxy) expect((await setup(engine, { tls: true, allowSelfSigned: true })).json.message).toContain("Verschlüsselung");
      } finally {
        await proxy?.close();
      }
    }, 40_000);
  });
}

describe.skipIf(!running.clickhouse)("ClickHouse mit festem readonly=1", () => {
  it("liest auch dann, wenn der Nutzer keine Einstellungen setzen darf", async () => {
    const config: DatabaseConfig = { engine: "clickhouse", host: "127.0.0.1", port: TARGETS.clickhouse.port, database: "dt_shop", user: "dt_fest", tls: false, allowSelfSigned: false, root: "dt_shop" };
    await withDatabase(config, { password: DB_PASSWORD }, async (session) => {
      expect(await session.canWrite()).toBe(false);
      expect((await session.rows({ schema: "dt_shop", name: "artikel" }, { filter: [], sort: [], limit: 10, offset: 0 })).lines).toHaveLength(4);
    });
  });
});

describe("Supabase", () => {
  const body = { engine: "supabase", name: "Shop", project: "abcdefghijklmnopqrst", host: "aws-0-eu-central-1.pooler.supabase.com", password: "x" };
  const post = (change: object) => api("anna", "POST", "/api/admin/sources/database", { ...body, ...change });
  const config: DatabaseConfig = { engine: "supabase", host: "localhost", port: TARGETS.postgresql.port, database: "dt_shop", user: "dt_schreiber", tls: true, allowSelfSigned: false, root: "Shop" };

  it("nimmt nur den Pooler von Supabase und verlangt Kennung und Passwort", async () => {
    for (const host of ["db.firma.de", "pooler.supabase.com.boese.de", "x.pooler.supabase.com.boese.de", "db.abcdefghijklmnopqrst.supabase.co"]) expect((await post({ host })).json.message).toContain("Session-Poolers");
    expect((await post({ project: "a.b" })).json.message).toContain("Projekt-Kennung");
    expect((await post({ password: "" })).json.message).toContain("Passwort");
  });

  it("bringt gültige Stammzertifikate mit", () => {
    for (const pem of SUPABASE_CA) {
      const certificate = new X509Certificate(pem);
      expect(certificate.subject).toContain("O=Supabase Inc");
      expect(certificate.ca && certificate.verify(certificate.publicKey)).toBe(true);
      expect(new Date(certificate.validTo).getTime()).toBeGreaterThan(Date.now());
    }
  });

  it("vertraut nur der eigenen Zertifizierungsstelle, blendet interne Schemas aus und findet leere Tabellen", async () => {
    const proxy = await startTlsProxy("postgresql");
    try {
      const credentials = { password: DB_PASSWORD };
      const target = { ...config, port: proxy.port };
      await expect(withDatabase(target, credentials, (session) => session.version())).rejects.toThrow("nicht vertrauenswürdig");
      const session = await openPostgres(target, credentials, [proxy.certificate]);
      expect(new Set((await session.tables(100)).map((table) => table.schema))).toEqual(new Set(["public", "lager", "rls"]));
      expect(await session.hiddenTables!()).toEqual(["rls.fremd", "rls.ohne"]);
      expect((await session.rows({ schema: "rls", name: "passend" }, { filter: [], sort: [], limit: 5, offset: 0 })).lines).toHaveLength(1);
      await session.close();
    } finally {
      await proxy.close();
    }
  });

  it("zeigt den Hinweis auch bei PostgreSQL in der Ampel", async () => {
    const created = await setup("postgresql", { user: "dt_schreiber", name: "RLS" });
    expect(created.json.source.healthChecks.find((check: { id: string }) => check.id === "rls")).toMatchObject({ status: "yellow", message: expect.stringContaining("rls.fremd, rls.ohne.") });
    await sql`delete from sources where id = ${created.json.source.id}`;
  });
});
