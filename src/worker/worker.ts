import { hostname } from "node:os";
import { purgeExpiredSessions } from "../auth/sessions.js";
import type { Config } from "../config.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";

export interface WorkerDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS">;
  logger: Logger;
}

export interface RunningWorker {
  workerId: string;
  stop(): Promise<void>;
}

/**
 * Hintergrundprozess. In M0 meldet er nur regelmäßig ein Lebenszeichen.
 * Synchronisierung, Gesundheitsprüfung der Quellen und Alarmregeln kommen in späteren Meilensteinen dazu.
 */
export async function startWorker({ sql, config, logger }: WorkerDeps): Promise<RunningWorker> {
  const workerId = `${hostname()}-${process.pid}`;
  const startedAt = new Date();

  const heartbeat = async (): Promise<void> => {
    try {
      await sql`
        insert into worker_heartbeat (worker_id, version, started_at, last_seen)
        values (${workerId}, ${config.APP_VERSION}, ${startedAt}, now())
        on conflict (worker_id) do update set last_seen = now(), version = excluded.version`;
      // Aufräumen: Einträge alter Container (z.B. nach einem Update), abgelaufene Sitzungen, Anmeldeschritte und Links.
      await sql`delete from worker_heartbeat where last_seen < now() - interval '1 day'`;
      await purgeExpiredSessions(sql);
      await sql`delete from login_challenges where expires_at < now()`;
      await sql`delete from user_links where expires_at < now()`;
      await sql`delete from setup_sessions where expires_at < now()`;
    } catch (error) {
      logger.error({ err: error }, "Lebenszeichen konnte nicht geschrieben werden");
    }
  };

  await heartbeat();
  const timer = setInterval(() => void heartbeat(), config.WORKER_HEARTBEAT_SECONDS * 1000);
  logger.info({ workerId }, "Worker gestartet");

  return {
    workerId,
    async stop() {
      clearInterval(timer);
      await sql`delete from worker_heartbeat where worker_id = ${workerId}`;
      logger.info({ workerId }, "Worker beendet");
    },
  };
}
