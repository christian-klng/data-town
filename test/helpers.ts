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

/**
 * Verzeichnis mit pg_dump und pg_restore für die Tests von Backup und Rollback (M7).
 * - PG_BIN_DIR gesetzt oder pg_dump im PATH (z.B. in der CI): diese Werkzeuge.
 * - Sonst Hüllskripte, die die Werkzeuge im Postgres-Container aus dev/docker-compose.yml aufrufen. Daten fließen
 *   über stdin/stdout, die Verbindung über PG*-Variablen (im Container: 127.0.0.1:5432).
 */
export async function pgToolsBinDir(): Promise<string | undefined> {
  if (process.env.PG_BIN_DIR) return process.env.PG_BIN_DIR;
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync("pg_dump", ["--version"], { stdio: "ignore" });
    return undefined;
  } catch {
    // weiter mit Docker
  }
  const container = process.env.TEST_PG_CONTAINER ?? "data-town-dev-postgres-1";
  const dir = await mkdtemp(path.join(tmpdir(), "data-town-pgtools-"));
  const { chmod } = await import("node:fs/promises");
  for (const tool of ["pg_dump", "pg_restore"]) {
    const file = path.join(dir, tool);
    await writeFile(
      file,
      `#!/bin/sh\nexec docker exec -i -e PGHOST=127.0.0.1 -e PGPORT=5432 -e PGUSER -e PGPASSWORD -e PGDATABASE ${container} ${tool} "$@"\n`,
    );
    await chmod(file, 0o755);
  }
  return dir;
}

/**
 * Stellt jede Person in jeder Quelle auf „Angepasst“, auch künftige. Für Tests, die einzelne Rechte prüfen: Dort hat
 * niemand etwas, bis es vergeben wird. Den Standard „Wie global“ prüft source-access.test.ts.
 */
export async function customAccessByDefault(sql: Sql): Promise<void> {
  await sql.unsafe(`
    create function test_custom_access() returns trigger language plpgsql as $$ begin
      insert into user_source_access (user_id, source_id, mode)
        select u.id, s.id, 'custom' from users u cross join sources s on conflict do nothing;
      return null;
    end $$;
    create trigger test_custom_access after insert on users for each statement execute function test_custom_access();
    create trigger test_custom_access after insert on sources for each statement execute function test_custom_access();
    insert into user_source_access (user_id, source_id, mode) select u.id, s.id, 'custom' from users u cross join sources s
      on conflict do nothing;`);
}
