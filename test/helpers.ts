import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { createDb, type Sql } from "../src/db/client.js";

/** Lokal: Datenbank aus dev/docker-compose.yml. In CI per Umgebungsvariable gesetzt. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://access_one:access_one_dev@127.0.0.1:54320/access_one_test";

export const silentLogger = pino({ level: "silent" });

export function testDb(): Sql {
  return createDb(TEST_DATABASE_URL, { max: 3 });
}

/** Leert die Test-Datenbank vollständig. */
export async function resetDatabase(sql: Sql): Promise<void> {
  await sql.unsafe("drop schema public cascade; create schema public;");
}

/** Legt ein temporäres Verzeichnis mit Migrationsdateien an. */
export async function migrationsDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "access-one-migrations-"));
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(path.join(dir, name), content)));
  return dir;
}
