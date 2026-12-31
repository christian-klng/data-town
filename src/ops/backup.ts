import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { appendAudit } from "../audit/audit.js";
import type { Sql } from "../db/client.js";
import { DatabaseNewerError, migrate, type MigrateResult } from "../db/migrate.js";
import type { Logger } from "../logger.js";
import type { PgTools } from "./pgtools.js";

/**
 * Backup vor Migrationen, Rollback und Wiederherstellung (KONZEPT.md, Abschnitt 12).
 *
 * - Stehen Migrationen aus, sichert die App vorher die Datenbank. Ohne Backup keine Migration.
 * - Mit DATA_TOWN_RESTORE spielt die App beim Start ein Backup ein, vorher sichert sie den aktuellen Stand.
 * - Beides geschieht innerhalb der Migrationssperre, damit web und worker nicht doppelt arbeiten.
 */

/** So viele Backups je Art behält die App, ältere löscht sie. */
export const KEEP_BACKUPS = 5;

const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)_(vor-[a-z0-9.+-]+)_schema-(\d+)\.dump$/;

export interface BackupFile {
  name: string;
  /** z.B. "vor-0.7.0" oder "vor-wiederherstellung" */
  kind: string;
  schemaVersion: number;
  createdAt: Date;
  size: number;
}

export interface DatabaseStartOptions {
  sql: Sql;
  logger: Logger;
  appVersion: string;
  /** Ohne Verzeichnis kein Backup (nur bei der Entwicklung erlaubt, siehe config.ts). */
  backupDir?: string;
  tools: PgTools;
  /** Name der Backup-Datei, die beim Start eingespielt werden soll (DATA_TOWN_RESTORE). */
  restore?: string;
  migrationsDir?: string;
}

export interface DatabaseStartResult extends MigrateResult {
  backup: string | null;
  restored: { file: string; safetyBackup: string | null } | null;
}

/** Spielt bei Bedarf ein Backup ein, sichert vor Migrationen und spielt sie ein. Für den Start von web und worker. */
export async function prepareDatabase(options: DatabaseStartOptions): Promise<DatabaseStartResult> {
  const { sql, logger, backupDir } = options;
  let backup: string | null = null;
  let restored: DatabaseStartResult["restored"] = null;

  try {
    const result = await migrate(sql, {
      dir: options.migrationsDir,
      logger,
      onLocked: async ({ schemaVersion }) => {
        if (!options.restore) return;
        restored = await restoreBackup({ ...options, file: options.restore, appSchemaVersion: schemaVersion });
      },
      beforeApply: async ({ currentVersion }) => {
        if (currentVersion === 0) return; // leere Datenbank: nichts zu sichern
        if (!backupDir) {
          logger.warn("Kein BACKUP_DIR gesetzt: Migrationen ohne Backup (nur bei der Entwicklung zulässig)");
          return;
        }
        backup = await createBackup({ ...options, backupDir, kind: `vor-${options.appVersion}`, schemaVersion: currentVersion });
      },
    });
    if (restored) await auditRestore(sql, restored, options.appVersion);
    return { ...result, backup, restored };
  } catch (error) {
    if (error instanceof DatabaseNewerError) {
      // Ohne „cause“: pino hängt dessen Meldung sonst an das Ende der Backup-Liste an.
      throw new Error(`${error.message}\n${await rollbackHelp(backupDir, error.appVersion)}`);
    }
    throw error;
  }
}

/** Legt ein Backup an, prüft es und löscht ältere derselben Art. Liefert den Dateinamen. */
export async function createBackup(options: {
  sql: Sql;
  logger: Logger;
  tools: PgTools;
  backupDir: string;
  kind: string;
  schemaVersion: number;
}): Promise<string> {
  const { backupDir, tools, logger } = options;
  const name = `${timestamp(new Date())}_${options.kind}_schema-${options.schemaVersion}.dump`;
  const target = path.join(backupDir, name);
  const partial = `${target}.partial`;
  logger.info({ backup: name }, "Backup wird angelegt");
  try {
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    await tools.dump(partial);
    // Lesbar und vollständig? Die Sicherung muss die erwartete Schema-Version enthalten.
    const contained = await tools.schemaVersionOf(partial);
    if (contained !== options.schemaVersion) {
      throw new Error(`Das Backup enthält Schema-Version ${contained} statt ${options.schemaVersion}.`);
    }
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Backup in ${backupDir} fehlgeschlagen, deshalb werden keine Datenbankänderungen eingespielt. ${message}`,
      { cause: error },
    );
  }
  const size = (await stat(target)).size;
  logger.info({ backup: name, bytes: size }, "Backup angelegt");
  await pruneBackups(backupDir, options.kind, logger);
  return name;
}

/** Alle Backups im Verzeichnis, neueste zuerst. */
export async function listBackups(backupDir: string): Promise<BackupFile[]> {
  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch {
    return [];
  }
  const files: BackupFile[] = [];
  for (const name of names) {
    const match = FILE_PATTERN.exec(name);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    const [date, time] = match[1].split("T");
    files.push({
      name,
      kind: match[2],
      schemaVersion: Number(match[3]),
      createdAt: new Date(`${date}T${time?.slice(0, -1).replaceAll("-", ":")}Z`),
      size: (await stat(path.join(backupDir, name))).size,
    });
  }
  return files.sort((a, b) => b.name.localeCompare(a.name));
}

/** Behält die neuesten KEEP_BACKUPS Backups. „vor-<Version>“ zählt als eine Art, „vor-wiederherstellung“ als andere. */
async function pruneBackups(backupDir: string, kind: string, logger: Logger): Promise<void> {
  const group = (name: string) => (name === "vor-wiederherstellung" ? name : "update");
  const files = (await listBackups(backupDir)).filter((file) => group(file.kind) === group(kind));
  for (const file of files.slice(KEEP_BACKUPS)) {
    await rm(path.join(backupDir, file.name), { force: true });
    logger.info({ backup: file.name }, "Altes Backup gelöscht");
  }
}

/**
 * Spielt ein Backup ein: prüfen, aktuellen Stand sichern, in einem neuen Schema einspielen und erst bei Erfolg
 * austauschen. Schlägt das Einspielen fehl, bleibt die Datenbank, wie sie war.
 */
async function restoreBackup(options: DatabaseStartOptions & { file: string; appSchemaVersion: number }) {
  const { sql, logger, tools, backupDir } = options;
  if (!backupDir) throw new Error("DATA_TOWN_RESTORE ist gesetzt, aber kein BACKUP_DIR.");
  const name = options.file.trim();
  if (name !== path.basename(name) || name.startsWith(".")) {
    throw new Error(`DATA_TOWN_RESTORE muss ein Dateiname aus ${backupDir} sein, ohne Pfad: "${name}"`);
  }
  const file = path.join(backupDir, name);
  try {
    await access(file);
  } catch {
    throw new Error(`Das Backup "${name}" aus DATA_TOWN_RESTORE gibt es nicht.\n${await backupListText(backupDir)}`);
  }

  const checksum = await sha256(file);
  if (await alreadyRestored(sql, name, checksum)) {
    logger.warn(
      { backup: name },
      "Dieses Backup wurde schon eingespielt, es passiert nichts. DATA_TOWN_RESTORE kann entfernt werden.",
    );
    return null;
  }

  const backupVersion = await tools.schemaVersionOf(file);
  if (backupVersion > options.appSchemaVersion) {
    throw new Error(
      `Das Backup "${name}" hat Schema-Version ${backupVersion}, diese App kennt nur bis ${options.appSchemaVersion}. ` +
        "Bitte eine passende App-Version starten oder ein älteres Backup wählen.",
    );
  }

  const currentVersion = await databaseSchemaVersion(sql);
  const safetyBackup =
    currentVersion > 0
      ? await createBackup({ sql, logger, tools, backupDir, kind: "vor-wiederherstellung", schemaVersion: currentVersion })
      : null;

  logger.warn({ backup: name, schemaVersion: backupVersion }, "Backup wird eingespielt");
  await sql.unsafe("drop schema if exists restore_previous cascade; alter schema public rename to restore_previous; create schema public;");
  try {
    await tools.restore(file);
  } catch (error) {
    await sql.unsafe("drop schema public cascade; alter schema restore_previous rename to public;");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Einspielen von "${name}" fehlgeschlagen, die Datenbank ist unverändert. ${message}`, { cause: error });
  }
  await sql.unsafe("drop schema restore_previous cascade;");
  await sql`
    create table if not exists restore_history (
      id bigserial primary key,
      file text not null,
      checksum text not null,
      schema_version integer not null,
      safety_backup text,
      restored_at timestamptz not null default now()
    )`;
  await sql`
    insert into restore_history (file, checksum, schema_version, safety_backup)
    values (${name}, ${checksum}, ${backupVersion}, ${safetyBackup})`;
  logger.warn({ backup: name, safetyBackup }, "Backup eingespielt");
  return { file: name, safetyBackup };
}

async function auditRestore(sql: Sql, restored: { file: string; safetyBackup: string | null }, appVersion: string) {
  await appendAudit(sql, {
    category: "system",
    action: "system.restore",
    actorLabel: "System",
    details: { file: restored.file, safetyBackup: restored.safetyBackup, appVersion },
  });
}

async function alreadyRestored(sql: Sql, file: string, checksum: string): Promise<boolean> {
  const [exists] = await sql<{ exists: boolean }[]>`select to_regclass('public.restore_history') is not null as exists`;
  if (!exists?.exists) return false;
  const [row] = await sql<{ found: boolean }[]>`
    select exists (select 1 from restore_history where file = ${file} and checksum = ${checksum}) as found`;
  return row?.found === true;
}

async function databaseSchemaVersion(sql: Sql): Promise<number> {
  const [exists] = await sql<{ exists: boolean }[]>`select to_regclass('public.schema_migrations') is not null as exists`;
  if (!exists?.exists) return 0;
  const [row] = await sql<{ version: number | null }[]>`select max(version) as version from schema_migrations`;
  return row?.version ?? 0;
}

async function rollbackHelp(backupDir: string | undefined, appSchemaVersion: number): Promise<string> {
  if (!backupDir) return "";
  return (
    "Rollback: DATA_TOWN_RESTORE auf ein Backup setzen (in Coolify oder .env) und neu ausrollen " +
    `(diese App kennt Schema-Version bis ${appSchemaVersion}).\n${await backupListText(backupDir)}`
  );
}

async function backupListText(backupDir: string): Promise<string> {
  const files = await listBackups(backupDir);
  if (files.length === 0) return `In ${backupDir} liegen keine Backups.`;
  return `Vorhandene Backups in ${backupDir}:\n${files.map((file) => `  ${file.name}`).join("\n")}`;
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(":", "-");
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
