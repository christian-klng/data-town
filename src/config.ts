import { z } from "zod";

const booleanFromEnv = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .default("false")
  .transform((value) => value === "true" || value === "1" || value === "yes");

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
  /** Öffentliche Adresse der Instanz, z.B. https://data-town.firma.de. Ohne Angabe aus der Anfrage abgeleitet. */
  PUBLIC_URL: z
    .url()
    .optional()
    .or(z.literal("").transform(() => undefined))
    .transform((value) => value?.replace(/\/+$/, "")),
  /** Nur für die lokale Entwicklung: IdP über http statt https erlauben. */
  ALLOW_INSECURE_IDP: booleanFromEnv,
  /** Höchstdauer einer Sitzung in der Oberfläche. */
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
});

export type Config = z.infer<typeof configSchema>;

/** Liest die Konfiguration aus Umgebungsvariablen und bricht mit klarer Meldung ab, wenn etwas fehlt. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Ungültige Konfiguration:\n${details}`);
  }
  return result.data;
}
