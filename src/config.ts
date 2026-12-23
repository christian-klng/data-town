import { z } from "zod";
import { isLoopbackHost } from "./safety/https.js";

const configSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL fehlt"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_VERSION: z.string().min(1).default("dev"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  WORKER_HEARTBEAT_SECONDS: z.coerce.number().int().min(1).default(30),
  /** Hauptschlüssel für den Tresor. Liegt nie in der Datenbank. */
  DATA_TOWN_MASTER_KEY: z
    .string({ error: "DATA_TOWN_MASTER_KEY fehlt" })
    .min(32, "DATA_TOWN_MASTER_KEY muss mindestens 32 Zeichen lang sein"),
  /** Bisheriger Hauptschlüssel, nur beim Wechsel gesetzt: Beim Start wird alles auf DATA_TOWN_MASTER_KEY umgeschlüsselt. */
  DATA_TOWN_MASTER_KEY_OLD: emptyAsDefault(
    z.string().min(32, "DATA_TOWN_MASTER_KEY_OLD muss mindestens 32 Zeichen lang sein").optional(),
  ),
  /** Öffentliche Adresse der Instanz, z.B. https://data-town.firma.de. Ohne Angabe aus der Anfrage abgeleitet. http nur für localhost. */
  PUBLIC_URL: z
    .url()
    .refine(isHttpsOrLocal, "PUBLIC_URL muss mit https:// beginnen (http:// nur für localhost)")
    .optional()
    .or(z.literal("").transform(() => undefined))
    .transform((value) => value?.replace(/\/+$/, "")),
  /** Höchstdauer einer Sitzung in der Oberfläche. */
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  /**
   * Verzeichnis für Backups vor Migrationen (KONZEPT.md, Abschnitt 12). Im Image /backups. Ohne Angabe außerhalb
   * des Images (Entwicklung) gibt es kein Backup vor Migrationen.
   */
  BACKUP_DIR: z.string().optional().transform((value) => value || undefined),
  /** Verzeichnis mit pg_dump und pg_restore, falls sie nicht im PATH liegen. */
  PG_BIN_DIR: z.string().optional().transform((value) => value || undefined),
  /** Name einer Backup-Datei, die beim Start eingespielt wird (Rollback, Wiederherstellung). */
  DATA_TOWN_RESTORE: z.string().optional().transform((value) => value?.trim() || undefined),
  /** Tägliche Abfrage „Update verfügbar“ bei GitHub. */
  UPDATE_CHECK: emptyAsDefault(z.stringbool().default(true)),
  /** Betreute Instanz: Updates spielt der Betreiber ein. */
  DATA_TOWN_MANAGED: emptyAsDefault(z.stringbool().default(false)),
});

/** Läuft auch bei Werten, die schon als Adresse durchgefallen sind (z.B. leer). */
function isHttpsOrLocal(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

/** Leere Umgebungsvariablen (z.B. „${VAR:-}“ in der Deploy-Vorlage) zählen wie nicht gesetzt. */
function emptyAsDefault<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === "" ? undefined : value), schema);
}

export type Config = z.infer<typeof configSchema>;

/** Liest die Konfiguration aus Umgebungsvariablen und bricht mit klarer Meldung ab, wenn etwas fehlt. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse({
    ...env,
    BACKUP_DIR: env.BACKUP_DIR ?? (env.NODE_ENV === "production" ? "/backups" : undefined),
  });
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Ungültige Konfiguration:\n${details}`);
  }
  return result.data;
}
