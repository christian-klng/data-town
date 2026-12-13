import { hostname } from "node:os";
import { purgeExpiredSessions } from "../auth/sessions.js";
import type { Config } from "../config.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { purgeExpiredOAuth } from "../oauth/oauth.js";
import { syncDueSources } from "../sources/sources.js";

export interface WorkerDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS">;
  logger: Logger;
  vault: Vault;
  fetch?: typeof fetch;
}

export interface RunningWorker {
  workerId: string;
  stop(): Promise<void>;
}

/**
 * Hintergrundprozess: Lebenszeichen, Aufräumen und stündlich Synchronisierung mit Gesundheitsprüfung der Quellen.
 * Alarmregeln kommen in M5 dazu.
 */
export async function startWorker(deps: WorkerDeps): Promise<RunningWorker> {
  const { sql, config, logger } = deps;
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
      await sql`delete from github_manifest_states where expires_at < now()`;
      await purgeExpiredOAuth(sql);
    } catch (error) {
      logger.error({ err: error }, "Lebenszeichen konnte nicht geschrieben werden");
    }
  };

  // Synchronisierung läuft getrennt vom Lebenszeichen, damit eine langsame Quelle es nicht aufhält.
  let syncing: Promise<void> | null = null;
  const sync = (): Promise<void> => {
    syncing ??= syncDueSources({ sql, vault: deps.vault, logger, fetch: deps.fetch })
      .catch((error: unknown) => logger.error({ err: error }, "Synchronisierung fehlgeschlagen"))
      .finally(() => {
        syncing = null;
      });
    return syncing;
  };

  await heartbeat();
  const timer = setInterval(() => {
    void heartbeat();
    void sync();
  }, config.WORKER_HEARTBEAT_SECONDS * 1000);
  void sync();
  logger.info({ workerId }, "Worker gestartet");

  return {
    workerId,
    async stop() {
      clearInterval(timer);
      await syncing;
      await sql`delete from worker_heartbeat where worker_id = ${workerId}`;
      logger.info({ workerId }, "Worker beendet");
    },
  };
}
