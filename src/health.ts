import type { Config } from "./config.js";
import type { Sql } from "./db/client.js";
import { getSchemaVersion } from "./db/migrate.js";
import type { Logger } from "./logger.js";

export interface Health {
  /** ok: alles läuft · degraded: App erreichbar, Worker fehlt · down: Datenbank nicht erreichbar */
  status: "ok" | "degraded" | "down";
  version: string;
  database: { ok: boolean; schemaVersion: number | null };
  worker: { ok: boolean; lastSeen: string | null };
  /** Ist pgvector im Datenbank-Image vorhanden? Vorbereitung für den späteren Index (M9). */
  pgvector: boolean;
}

export async function checkHealth(
  sql: Sql,
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS">,
  logger?: Logger,
): Promise<Health> {
  try {
    const schemaVersion = await getSchemaVersion(sql);
    // Ein Worker gilt als lebendig, wenn er sich innerhalb von drei Intervallen gemeldet hat.
    const toleranceSeconds = config.WORKER_HEARTBEAT_SECONDS * 3;
    const [worker] = await sql<{ last_seen: Date | null; alive: boolean | null }[]>`
      select max(last_seen) as last_seen,
             bool_or(last_seen > now() - make_interval(secs => ${toleranceSeconds})) as alive
      from worker_heartbeat`;
    const [vector] = await sql<{ available: boolean }[]>`
      select exists (select 1 from pg_available_extensions where name = 'vector') as available`;

    const workerOk = worker?.alive === true;
    return {
      status: workerOk ? "ok" : "degraded",
      version: config.APP_VERSION,
      database: { ok: true, schemaVersion },
      worker: { ok: workerOk, lastSeen: worker?.last_seen?.toISOString() ?? null },
      pgvector: vector?.available === true,
    };
  } catch (error) {
    // Details nur ins Log, nicht in die öffentliche Antwort.
    logger?.error({ err: error }, "Gesundheitsprüfung: Datenbank nicht erreichbar");
    return {
      status: "down",
      version: config.APP_VERSION,
      database: { ok: false, schemaVersion: null },
      worker: { ok: false, lastSeen: null },
      pgvector: false,
    };
  }
}
