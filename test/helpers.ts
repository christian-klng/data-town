import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { createVault } from "../src/crypto/vault.js";
import { createDb, type Sql } from "../src/db/client.js";
import type { AppDeps } from "../src/web/server.js";

/** Lokal: Datenbank aus dev/docker-compose.yml. In CI per Umgebungsvariable gesetzt. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://data_town:data_town_dev@127.0.0.1:54320/data_town_test";

export const silentLogger = pino({ level: "silent" });

/** Reiner Testwert. */
export const TEST_MASTER_KEY = "test-master-key-only-for-automated-tests-0001";

export function testDb(): Sql {
  return createDb(TEST_DATABASE_URL, { max: 3 });
}

export function testDeps(sql: Sql, overrides: Partial<AppDeps["config"]> = {}): AppDeps {
  return {
    sql,
    logger: silentLogger,
    vault: createVault(TEST_MASTER_KEY),
    config: {
      APP_VERSION: "1.2.3-test",
      WORKER_HEARTBEAT_SECONDS: 30,
      PUBLIC_URL: "http://data-town.test",
      SESSION_HOURS: 12,
      ALLOW_INSECURE_IDP: true,
      ...overrides,
    },
  };
}

/** Leert die Test-Datenbank vollständig. */
export async function resetDatabase(sql: Sql): Promise<void> {
  await sql.unsafe("drop schema public cascade; create schema public;");
}

/** Legt ein temporäres Verzeichnis mit Migrationsdateien an. */
export async function migrationsDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "data-town-migrations-"));
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(path.join(dir, name), content)));
  return dir;
}
