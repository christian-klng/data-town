import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../logger.js";
import type { Sql } from "./client.js";

/**
 * Fester Schlüssel für die Postgres-Sperre. Starten web und worker gleichzeitig,
 * spielt nur einer die Migrationen ein, der andere wartet.
 */
const MIGRATION_LOCK_ID = 7_412_001;

/** Funktioniert aus src/ (tsx) und aus dist/ (Build), beide liegen eine Ebene unter dem Projekt. */
export const defaultMigrationsDir = fileURLToPath(new URL("../../migrations", import.meta.url));

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

/** Die Datenbank enthält Migrationen, die diese App-Version nicht kennt (Rollback ohne Wiederherstellung). */
export class DatabaseNewerError extends Error {
  constructor(
    message: string,
    readonly databaseVersion: number,
    readonly appVersion: number,
  ) {
    super(message);
    this.name = "DatabaseNewerError";
  }
}

export interface MigrateHooks {
  /**
   * Läuft als Erstes innerhalb der Migrationssperre, z.B. für eine Wiederherstellung aus einem Backup.
   * `schemaVersion` ist die höchste Migration, die diese App kennt.
   */
  onLocked?: (info: { schemaVersion: number }) => Promise<void>;
  /** Läuft innerhalb der Sperre direkt vor dem Einspielen, nur wenn Migrationen ausstehen (z.B. für ein Backup). */
  beforeApply?: (info: { currentVersion: number; pending: Migration[] }) => Promise<void>;
}

export interface MigrateResult {
  applied: Migration[];
  schemaVersion: number;
}

export async function loadMigrations(dir: string = defaultMigrationsDir): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((file) => FILE_PATTERN.test(file)).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match?.[1] || !match[2]) continue;
    const sql = await readFile(path.join(dir, file), "utf8");
    migrations.push({
      version: Number(match[1]),
      name: match[2],
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    });
  }
  const versions = new Set<number>();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new Error(`Migrationsnummer ${migration.version} ist doppelt vergeben.`);
    }
    versions.add(migration.version);
  }
  return migrations;
}

/**
 * Spielt alle fehlenden Migrationen ein, jede in einer eigenen Transaktion.
 * Übersprungene App-Versionen sind kein Problem: Es wird einfach alles Fehlende nachgeholt.
 * Ist die Datenbank neuer als die App (Rollback ohne Backup), startet die App bewusst nicht.
 */
export async function migrate(
  sql: Sql,
  options: { dir?: string; logger?: Logger } & MigrateHooks = {},
): Promise<MigrateResult> {
  const migrations = await loadMigrations(options.dir);
  const known = new Map(migrations.map((migration) => [migration.version, migration]));
  const schemaVersion = Math.max(0, ...migrations.map((migration) => migration.version));
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(${MIGRATION_LOCK_ID})`;
    try {
      await options.onLocked?.({ schemaVersion });
      await conn`
        create table if not exists schema_migrations (
          version integer primary key,
          name text not null,
          checksum text not null,
          applied_at timestamptz not null default now()
        )`;
      const rows = await conn<{ version: number; name: string; checksum: string }[]>`
        select version, name, checksum from schema_migrations order by version`;

      for (const row of rows) {
        const migration = known.get(row.version);
        if (!migration) {
          throw new DatabaseNewerError(
            `Die Datenbank enthält Migration ${row.version} (${row.name}), die diese App-Version nicht kennt. ` +
              "Die Datenbank ist neuer als die App. Für ein Rollback bitte das Backup von vor dem Update einspielen.",
            Math.max(...rows.map((r) => r.version)),
            schemaVersion,
          );
        }
        if (migration.checksum !== row.checksum) {
          throw new Error(
            `Migration ${row.version} (${row.name}) wurde verändert, nachdem sie eingespielt war. ` +
              "Eingespielte Migrationen dürfen nicht mehr geändert werden; Änderungen gehören in eine neue Migration.",
          );
        }
      }

      const appliedVersions = new Set(rows.map((row) => row.version));
      const pending = migrations.filter((migration) => !appliedVersions.has(migration.version));
      if (pending.length > 0) {
        await options.beforeApply?.({ currentVersion: Math.max(0, ...appliedVersions), pending });
      }
      for (const migration of pending) {
        options.logger?.info({ migration: label(migration) }, "Migration wird eingespielt");
        await conn`begin`;
        try {
          await conn.unsafe(migration.sql);
          await conn`
            insert into schema_migrations (version, name, checksum)
            values (${migration.version}, ${migration.name}, ${migration.checksum})`;
          await conn`commit`;
        } catch (error) {
          await conn`rollback`;
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Migration ${label(migration)} fehlgeschlagen: ${message}`, {
            cause: error,
          });
        }
      }

      return { applied: pending, schemaVersion };
    } finally {
      await conn`select pg_advisory_unlock(${MIGRATION_LOCK_ID})`;
    }
  } finally {
    conn.release();
  }
}

export async function getSchemaVersion(sql: Sql): Promise<number> {
  const [row] = await sql<{ version: number | null }[]>`select max(version) as version from schema_migrations`;
  return row?.version ?? 0;
}

/** Name wie die Datei, z.B. "0002_rollen". */
function label(migration: Migration): string {
  return `${String(migration.version).padStart(4, "0")}_${migration.name}`;
}
