import { z } from "zod";

const configSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL fehlt"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_VERSION: z.string().min(1).default("dev"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  WORKER_HEARTBEAT_SECONDS: z.coerce.number().int().min(1).default(30),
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
