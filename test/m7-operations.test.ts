import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appendAudit, listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { defaultMigrationsDir, getSchemaVersion, migrate } from "../src/db/migrate.js";
import { buildOperator, loadOperatorConfig, parseInstances } from "../src/operator/operator.js";
import { createBackup, KEEP_BACKUPS, listBackups, prepareDatabase } from "../src/ops/backup.js";
import { createPgTools, parseSchemaVersion, type PgTools } from "../src/ops/pgtools.js";
import { availableUpdate, checkForUpdate, isNewer, RELEASES_URL } from "../src/ops/updates.js";
import { buildServer } from "../src/web/server.js";
import { startWorker } from "../src/worker/worker.js";
import {
  migrationsDir,
  pgToolsBinDir,
  resetDatabase,
  silentLogger,
  TEST_DATABASE_URL,
  testDb,
  testDeps,
} from "./helpers.js";

/**
 * M7 „Betrieb und Pilot“ gegen echtes Postgres mit echtem pg_dump und pg_restore: Backup vor Migrationen, echter
 * Rollback (Backup einspielen nach einer Migration), „Update verfügbar“ und die Betreiber-Sicht.
 */

const sql = testDb();
let tools: PgTools;
let backupDir = "";
let oldMigrations = "";
let realMaxVersion = 0;

beforeAll(async () => {
  tools = createPgTools(TEST_DATABASE_URL, { binDir: await pgToolsBinDir() });
  // „Alte App“: alle echten Migrationen außer der neuesten. So entsteht ein echtes Update mit echter Migration.
  const files = (await readdir(defaultMigrationsDir)).filter((file) => file.endsWith(".sql")).sort();
  realMaxVersion = Number(files.at(-1)!.slice(0, 4));
  const contents: Record<string, string> = {};
  for (const file of files.slice(0, -1)) contents[file] = await readFile(path.join(defaultMigrationsDir, file), "utf8");
  oldMigrations = await migrationsDir(contents);
});

beforeEach(async () => {
  await resetDatabase(sql);
  await sql.unsafe("drop schema if exists restore_previous cascade");
  backupDir = await mkdtemp(path.join(tmpdir(), "data-town-backups-"));
});

afterAll(async () => {
  await sql.end();
});

const start = (options: { dir?: string; restore?: string; appVersion?: string; tools?: PgTools; noBackupDir?: boolean } = {}) =>
  prepareDatabase({
    sql,
    logger: silentLogger,
    appVersion: options.appVersion ?? "0.7.0",
    backupDir: options.noBackupDir ? undefined : backupDir,
    tools: options.tools ?? tools,
    restore: options.restore,
    migrationsDir: options.dir,
  });

async function addUser(email: string): Promise<void> {
  await sql`insert into users (email, display_name, role, password_hash) values (${email}, ${email}, 'mitarbeiter', 'x')`;
}

async function userEmails(): Promise<string[]> {
  const rows = await sql<{ email: string }[]>`select email from users order by email`;
  return rows.map((row) => row.email);
}

describe("Backup vor Migrationen", () => {
  it("sichert nicht bei leerer Datenbank und nicht ohne ausstehende Migrationen", async () => {
    const first = await start();
    expect(first.applied.length).toBeGreaterThan(0);
    expect(first.backup).toBeNull();
    const second = await start();
    expect(second.applied).toHaveLength(0);
    expect(second.backup).toBeNull();
    expect(await listBackups(backupDir)).toHaveLength(0);
  });

  it("legt vor dem Update ein lesbares Backup mit Version und Schema-Version im Namen an", async () => {
    await start({ dir: oldMigrations, appVersion: "0.6.0" });
    await addUser("vorher@firma.test");

    const result = await start({ appVersion: "0.7.0" });
    expect(result.applied.map((m) => m.version)).toEqual([realMaxVersion]);
    expect(result.backup).toMatch(
      new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z_vor-0\\.7\\.0_schema-${await previousVersion()}\\.dump$`),
    );
    const [backup] = await listBackups(backupDir);
    expect(backup).toMatchObject({ kind: "vor-0.7.0", schemaVersion: await previousVersion() });
    expect(backup!.size).toBeGreaterThan(1000);
    expect(await tools.schemaVersionOf(path.join(backupDir, backup!.name))).toBe(await previousVersion());
  });

  it("spielt ohne Backup keine Migration ein", async () => {
    await start({ dir: oldMigrations });
    const before = await getSchemaVersion(sql);
    const broken: PgTools = {
      ...tools,
      dump: async (file) => {
        await writeFile(file, "halb");
        throw new Error("Platte voll");
      },
    };
    await expect(start({ tools: broken })).rejects.toThrow(/Backup in .* fehlgeschlagen, deshalb werden keine Datenbankänderungen eingespielt\. Platte voll/);
    expect(await getSchemaVersion(sql)).toBe(before);
    expect(await readdir(backupDir)).toEqual([]); // keine halbe Datei
  });

  it(`behält die letzten ${KEEP_BACKUPS} Backups je Art`, async () => {
    await start();
    const version = await getSchemaVersion(sql);
    const names: string[] = [];
    for (let i = 0; i < KEEP_BACKUPS + 2; i++) {
      names.push(await createBackup({ sql, logger: silentLogger, tools, backupDir, kind: `vor-0.7.${i}`, schemaVersion: version }));
      await new Promise((resolve) => setTimeout(resolve, 1050)); // Zeitstempel im Namen sind sekundengenau
    }
    await createBackup({ sql, logger: silentLogger, tools, backupDir, kind: "vor-wiederherstellung", schemaVersion: version });
    const left = await listBackups(backupDir);
    expect(left.filter((file) => file.kind !== "vor-wiederherstellung").map((file) => file.name)).toEqual(
      names.slice(-KEEP_BACKUPS).reverse(),
    );
    expect(left.filter((file) => file.kind === "vor-wiederherstellung")).toHaveLength(1);
  }, 30_000);

  it("migriert bei der Entwicklung ohne Backup-Verzeichnis mit Warnung", async () => {
    await start({ dir: oldMigrations, noBackupDir: true });
    const result = await start({ noBackupDir: true });
    expect(result.applied).toHaveLength(1);
    expect(result.backup).toBeNull();
  });

  it("liest die Schema-Version aus dem SQL von pg_restore", () => {
    const script = "SET x;\nCOPY public.schema_migrations (version, name, checksum, applied_at) FROM stdin;\n1\ta\tx\tt\n10\tb\tx\tt\n8\tc\tx\tt\n\\.\n";
    expect(parseSchemaVersion(script)).toBe(10);
    expect(parseSchemaVersion("SET x;\n")).toBe(0);
  });
});

async function previousVersion(): Promise<number> {
  const files = (await readdir(oldMigrations)).sort();
  return Number(files.at(-1)!.slice(0, 4));
}

describe("Rollback: Backup einspielen nach einer Migration", () => {
  it("vollständig: Update, neue Daten, alte Version startet nicht, Wiederherstellung, Kette und Vermerk", async () => {
    // Alte Version mit Daten.
    await start({ dir: oldMigrations, appVersion: "0.6.0" });
    await addUser("vorher@firma.test");
    await appendAudit(sql, { category: "admin", action: "test.vorher", actorLabel: "Test" });

    // Update mit Migration und Backup, danach entstehen neue Daten.
    const update = await start({ appVersion: "0.7.0" });
    expect(update.backup).not.toBeNull();
    await addUser("nachher@firma.test");
    await appendAudit(sql, { category: "admin", action: "test.nachher", actorLabel: "Test" });
    expect(await getSchemaVersion(sql)).toBe(realMaxVersion);

    // Rollback ohne Wiederherstellung: Die alte App startet nicht und nennt die Backups.
    await expect(start({ dir: oldMigrations, appVersion: "0.6.0" })).rejects.toThrow(
      new RegExp(`neuer als die App[\\s\\S]*DATA_TOWN_RESTORE[\\s\\S]*${update.backup!.replaceAll(".", "\\.")}`),
    );

    // Rollback mit DATA_TOWN_RESTORE.
    const rollback = await start({ dir: oldMigrations, appVersion: "0.6.0", restore: update.backup! });
    expect(rollback.restored).toMatchObject({ file: update.backup });
    expect(rollback.applied).toHaveLength(0);
    expect(await getSchemaVersion(sql)).toBe(await previousVersion());
    expect(await userEmails()).toEqual(["vorher@firma.test"]);
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true });
    const actions = (await listAudit(sql, { limit: 50 })).map((entry) => entry.action);
    expect(actions).toContain("test.vorher");
    expect(actions).not.toContain("test.nachher");
    expect(actions[0]).toBe("system.restore");
    const [history] = await sql<{ file: string; safety_backup: string }[]>`select file, safety_backup from restore_history`;
    expect(history?.file).toBe(update.backup);

    // Der Stand von vor der Wiederherstellung ist gesichert, mit den neuen Daten.
    const safety = rollback.restored!.safetyBackup!;
    expect(safety).toMatch(new RegExp(`_vor-wiederherstellung_schema-${realMaxVersion}\\.dump$`));
    expect(history?.safety_backup).toBe(safety);
    expect(await tools.schemaVersionOf(path.join(backupDir, safety))).toBe(realMaxVersion);

    // Variable bleibt stehen: beim nächsten Start passiert nichts mehr.
    await addUser("nach-rollback@firma.test");
    const again = await start({ dir: oldMigrations, appVersion: "0.6.0", restore: update.backup! });
    expect(again.restored).toBeNull();
    expect(await userEmails()).toEqual(["nach-rollback@firma.test", "vorher@firma.test"]);

    // Erneutes Update auf die neue Version klappt nach dem Rollback.
    const reupdate = await start({ appVersion: "0.7.0", restore: update.backup! });
    expect(reupdate.applied.map((m) => m.version)).toEqual([realMaxVersion]);
    expect(reupdate.restored).toBeNull();
  });

  it("stellt mit der neuen Version auch den Stand nach einem Update wieder her (Wiederherstellung ohne Versionswechsel)", async () => {
    await start({ dir: oldMigrations, appVersion: "0.6.0" });
    await addUser("vorher@firma.test");
    const update = await start({ appVersion: "0.7.0" });
    await addUser("nachher@firma.test");

    // Backup ist älter als die App: einspielen, danach die fehlende Migration wieder einspielen.
    const restored = await start({ appVersion: "0.7.0", restore: update.backup! });
    expect(restored.restored?.file).toBe(update.backup);
    expect(restored.applied.map((m) => m.version)).toEqual([realMaxVersion]);
    expect(await userEmails()).toEqual(["vorher@firma.test"]);
  });

  it("lehnt ein Backup ab, das neuer ist als die App, und lässt die Datenbank unverändert", async () => {
    await start();
    await addUser("a@firma.test");
    const newer = await createBackup({ sql, logger: silentLogger, tools, backupDir, kind: "vor-0.8.0", schemaVersion: realMaxVersion });
    await resetDatabase(sql);
    await start({ dir: oldMigrations });
    await addUser("alt@firma.test");
    await expect(start({ dir: oldMigrations, restore: newer })).rejects.toThrow(/hat Schema-Version \d+, diese App kennt nur bis/);
    expect(await userEmails()).toEqual(["alt@firma.test"]);
  });

  it("nennt fehlende Dateien und lehnt Pfade ab", async () => {
    await start();
    await expect(start({ restore: "gibt-es-nicht.dump" })).rejects.toThrow(/gibt es nicht/);
    await expect(start({ restore: "../etc/passwd" })).rejects.toThrow(/ohne Pfad/);
  });

  it("lässt die Datenbank unverändert, wenn das Einspielen scheitert", async () => {
    await start({ dir: oldMigrations });
    await addUser("vorher@firma.test");
    const update = await start();
    await addUser("nachher@firma.test");
    const failing: PgTools = {
      ...tools,
      restore: async () => {
        throw new Error("Verbindung abgebrochen");
      },
    };
    await expect(start({ restore: update.backup!, tools: failing })).rejects.toThrow(/die Datenbank ist unverändert/);
    expect(await userEmails()).toEqual(["nachher@firma.test", "vorher@firma.test"]);
    const [leftover] = await sql<{ exists: boolean }[]>`select to_regnamespace('restore_previous') is not null as exists`;
    expect(leftover?.exists).toBe(false);
    expect(await getSchemaVersion(sql)).toBe(realMaxVersion);
  });

  it("spielt eine echte, aber beschädigte Datei nicht ein", async () => {
    await start({ dir: oldMigrations });
    await addUser("vorher@firma.test");
    const update = await start();
    const file = path.join(backupDir, update.backup!);
    const content = await readFile(file);
    await writeFile(file, content.subarray(0, Math.floor(content.length / 2)));
    await expect(start({ restore: update.backup! })).rejects.toThrow();
    expect(await userEmails()).toEqual(["vorher@firma.test"]);
    expect(await getSchemaVersion(sql)).toBe(realMaxVersion);
  });
});

describe("Update verfügbar", () => {
  const release = (tag: string, status = 200) => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ tag_name: tag, html_url: `https://github.com/christian-klng/data-town/releases/tag/${tag}` }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    return { fetchFn, calls };
  };

  beforeEach(async () => {
    await migrate(sql);
  });

  it("vergleicht nur Versionen der Form X.Y.Z", () => {
    expect(isNewer("0.7.0", "0.6.0")).toBe(true);
    expect(isNewer("0.10.0", "0.9.3")).toBe(true);
    expect(isNewer("1.0.0", "0.99.99")).toBe(true);
    expect(isNewer("0.6.0", "0.6.0")).toBe(false);
    expect(isNewer("0.5.9", "0.6.0")).toBe(false);
    expect(isNewer("0.7.0", "dev")).toBe(false);
    expect(isNewer("0.7.0-rc1", "0.6.0")).toBe(false);
  });

  it("fragt höchstens einmal am Tag und schickt keine Kennung mit", async () => {
    const { fetchFn, calls } = release("v0.7.0");
    await checkForUpdate({ sql, logger: silentLogger, fetch: fetchFn });
    await checkForUpdate({ sql, logger: silentLogger, fetch: fetchFn });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(RELEASES_URL);
    expect(calls[0]!.headers.get("user-agent")).toBe("data-town");
    expect([...calls[0]!.headers.keys()].sort()).toEqual(["accept", "user-agent"]);
    const [row] = await sql`select latest_version, release_url, error from update_check`;
    expect(row).toMatchObject({ latest_version: "0.7.0", error: null });

    // Nach mehr als 24 Stunden wieder. Ein Fehler lässt das letzte Ergebnis stehen.
    await sql`update update_check set checked_at = now() - interval '25 hours'`;
    await checkForUpdate({ sql, logger: silentLogger, fetch: release("v0.8.0", 500).fetchFn });
    const [after] = await sql`select latest_version, error from update_check`;
    expect(after).toMatchObject({ latest_version: "0.7.0", error: "GitHub antwortet mit 500" });
  });

  it("zeigt den Hinweis nur angemeldeten Admins, mit Satz je Betriebsart", async () => {
    await checkForUpdate({ sql, logger: silentLogger, fetch: release("v0.7.0").fetchFn, force: true });
    const people: Record<string, string> = {};
    for (const role of ["admin", "pruefer", "mitarbeiter"] as const) {
      const [row] = await sql<{ id: string }[]>`
        insert into users (email, display_name, role, password_hash)
        values (${`${role}@firma.test`}, ${role}, ${role}, ${await hashPassword("ein sicheres Passwort 1")}) returning id`;
      people[role] = `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}`;
    }
    const status = async (config: Parameters<typeof testDeps>[1], cookie?: string) => {
      const app = buildServer(testDeps(sql, config), { uiDir: "/nicht/vorhanden" });
      const response = await app.inject({ method: "GET", url: "/api/status", headers: cookie ? { cookie } : {} });
      await app.close();
      return response.json() as { version: string; update?: unknown };
    };
    const self = { APP_VERSION: "0.6.0", UPDATE_CHECK: true, DATA_TOWN_MANAGED: false };
    expect(await status(self, people.admin)).toEqual({
      version: "0.6.0",
      setupComplete: false,
      update: { latestVersion: "0.7.0", releaseUrl: "https://github.com/christian-klng/data-town/releases/tag/v0.7.0", managed: false },
    });
    expect((await status({ ...self, DATA_TOWN_MANAGED: true }, people.admin)).update).toMatchObject({ managed: true });
    expect((await status(self, people.pruefer)).update).toBeUndefined();
    expect((await status(self, people.mitarbeiter)).update).toBeUndefined();
    expect((await status(self)).update).toBeUndefined();
    expect((await status({ ...self, UPDATE_CHECK: false }, people.admin)).update).toBeUndefined();
    expect((await status({ ...self, APP_VERSION: "0.7.0" }, people.admin)).update).toBeUndefined();
  });

  it("der Worker fragt nur mit UPDATE_CHECK", async () => {
    const off = release("v0.7.0");
    const deps = testDeps(sql);
    const quiet = await startWorker({ sql, config: { ...deps.config, UPDATE_CHECK: false }, logger: silentLogger, vault: deps.vault, fetch: off.fetchFn });
    await quiet.stop();
    expect(off.calls.filter((call) => call.url === RELEASES_URL)).toHaveLength(0);

    const on = release("v0.7.0");
    const worker = await startWorker({ sql, config: { ...deps.config, UPDATE_CHECK: true }, logger: silentLogger, vault: deps.vault, fetch: on.fetchFn });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await worker.stop();
    expect(on.calls.filter((call) => call.url === RELEASES_URL)).toHaveLength(1);
    expect(await availableUpdate(sql, { APP_VERSION: "0.6.0", UPDATE_CHECK: true })).toMatchObject({ latestVersion: "0.7.0" });
  });
});

describe("Konfiguration für den Betrieb", () => {
  const base = { DATABASE_URL: "postgres://x", DATA_TOWN_MASTER_KEY: "x".repeat(32) };
  it("nutzt im Image /backups, prüft Update-Abfrage und betreuten Betrieb", () => {
    expect(loadConfig(base)).toMatchObject({ BACKUP_DIR: undefined, UPDATE_CHECK: true, DATA_TOWN_MANAGED: false });
    expect(loadConfig({ ...base, NODE_ENV: "production" }).BACKUP_DIR).toBe("/backups");
    expect(loadConfig({ ...base, UPDATE_CHECK: "false", DATA_TOWN_MANAGED: "true" })).toMatchObject({
      UPDATE_CHECK: false,
      DATA_TOWN_MANAGED: true,
    });
    // Leere Werte aus der Deploy-Vorlage („${VAR:-}“) zählen wie nicht gesetzt.
    expect(loadConfig({ ...base, UPDATE_CHECK: "", DATA_TOWN_MANAGED: "", DATA_TOWN_RESTORE: " " })).toMatchObject({
      UPDATE_CHECK: true,
      DATA_TOWN_MANAGED: false,
      DATA_TOWN_RESTORE: undefined,
    });
    expect(() => loadConfig({ ...base, UPDATE_CHECK: "vielleicht" })).toThrow(/UPDATE_CHECK/);
  });
});

describe("Betreiber-Sicht", () => {
  const PASSWORD = "betreiber-passwort-1234";
  const auth = (password: string) => ({ authorization: `Basic ${Buffer.from(`betreiber:${password}`).toString("base64")}` });

  function fakeInstances() {
    const requests: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url === RELEASES_URL) return Response.json({ tag_name: "v0.7.0", html_url: "https://github.com/x" });
      if (url.startsWith("https://a.example.test/")) {
        return Response.json({ status: "ok", version: "0.7.0", database: { ok: true, schemaVersion: 10 }, worker: { ok: true } });
      }
      if (url.startsWith("https://b.example.test/")) {
        return Response.json({ status: "degraded", version: "0.6.0", database: { ok: true, schemaVersion: 8 }, worker: { ok: false } });
      }
      if (url.startsWith("https://c.example.test/")) {
        return Response.json({ status: "down", version: "0.6.0", database: { ok: false, schemaVersion: null } }, { status: 503 });
      }
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    return { fetchFn, requests };
  }

  const instances = parseInstances(
    "Kunde A=https://a.example.test, Kunde <B>=https://b.example.test/irgendwas\nKunde C=https://c.example.test,Weg=https://weg.example.test",
  );

  it("liest die Liste der Instanzen und verlangt ein Passwort mit mindestens 16 Zeichen", () => {
    expect(instances.map((instance) => instance.url)).toEqual([
      "https://a.example.test",
      "https://b.example.test",
      "https://c.example.test",
      "https://weg.example.test",
    ]);
    expect(() => parseInstances("ohne Adresse")).toThrow(/Name=Adresse/);
    expect(() => parseInstances("A=ftp://x")).toThrow(/ungültig/);
    expect(() => loadOperatorConfig({ OPERATOR_INSTANCES: "A=https://a.test", OPERATOR_PASSWORD: "kurz" })).toThrow(/16 Zeichen/);
    expect(() => loadOperatorConfig({ OPERATOR_PASSWORD: PASSWORD })).toThrow(/OPERATOR_INSTANCES/);
    expect(loadOperatorConfig({ OPERATOR_INSTANCES: "A=https://a.test", OPERATOR_PASSWORD: PASSWORD }).OPERATOR_INSTANCES).toHaveLength(1);
  });

  it("zeigt nur Gesundheit und Version, nur mit Passwort", async () => {
    const { fetchFn, requests } = fakeInstances();
    const operator = buildOperator({ instances, password: PASSWORD, version: "0.7.0", logger: silentLogger, fetch: fetchFn });
    await operator.refreshLatestRelease();
    await operator.poll();

    // Ohne oder mit falschem Passwort nichts, die eigene Gesundheitsprüfung ohne Passwort.
    for (const headers of [{}, auth("falsch")]) {
      for (const url of ["/", "/api/instances"]) {
        const response = await operator.app.inject({ method: "GET", url, headers });
        expect(response.statusCode, url).toBe(401);
        expect(response.headers["www-authenticate"]).toContain("Basic");
        expect(response.body).not.toContain("Kunde");
      }
    }
    expect((await operator.app.inject({ method: "GET", url: "/health" })).json()).toEqual({ status: "ok", version: "0.7.0" });

    // Abgefragt wird nur /health der Instanzen.
    expect(requests.filter((url) => url !== RELEASES_URL).every((url) => url.endsWith("/health"))).toBe(true);

    const json = (await operator.app.inject({ method: "GET", url: "/api/instances", headers: auth(PASSWORD) })).json();
    expect(json.latestVersion).toBe("0.7.0");
    expect(json.instances).toMatchObject([
      { name: "Kunde A", state: "ok", version: "0.7.0", schemaVersion: 10, updateAvailable: false, error: null },
      { name: "Kunde <B>", state: "degraded", version: "0.6.0", schemaVersion: 8, updateAvailable: true },
      { name: "Kunde C", state: "down", version: "0.6.0", error: "Datenbank nicht erreichbar" },
      { name: "Weg", state: "down", version: null, lastReachableAt: null, error: "nicht erreichbar" },
    ]);
    expect(Object.keys(json.instances[0]).sort()).toEqual(
      ["checkedAt", "error", "lastReachableAt", "name", "schemaVersion", "state", "updateAvailable", "url", "version"].sort(),
    );

    const page = await operator.app.inject({ method: "GET", url: "/", headers: auth(PASSWORD) });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Data Town – Betreiber");
    expect(page.body).toContain("Kunde &#60;B&#62;");
    expect(page.body).not.toContain("Kunde <B>");
    expect(page.body).toContain("Update verfügbar");
    expect(page.body).toContain("4 Instanzen · 1 ok · 1 eingeschränkt · 2 nicht erreichbar");
    await operator.app.close();
  });

  it("behält Version und „zuletzt erreichbar“, wenn eine Instanz ausfällt", async () => {
    let up = true;
    const fetchFn = (async () => {
      if (!up) throw new TypeError("fetch failed");
      return Response.json({ status: "ok", version: "0.7.0", database: { schemaVersion: 10 } });
    }) as typeof fetch;
    const operator = buildOperator({
      instances: parseInstances("A=https://a.example.test"),
      password: PASSWORD,
      version: "0.7.0",
      logger: silentLogger,
      fetch: fetchFn,
      updateCheck: false,
    });
    await operator.poll();
    const reachable = operator.statuses()[0]!.lastReachableAt;
    up = false;
    await operator.poll();
    expect(operator.statuses()[0]).toMatchObject({ state: "down", version: "0.7.0", lastReachableAt: reachable, error: "nicht erreichbar" });
    await operator.app.close();
  });
});

afterAll(async () => {
  if (backupDir) await rm(backupDir, { recursive: true, force: true });
});
