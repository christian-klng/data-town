import { hostname } from "node:os";
import { purgeExpiredSessions } from "../auth/sessions.js";
import type { Config } from "../config.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import { evaluateAlarms } from "../alarms/evaluate.js";
import { processOutbox, purgeOutbox } from "../notify/outbox.js";
import { purgeTransfers } from "../mcp/transfers.js";
import { purgeExpiredOAuth } from "../oauth/oauth.js";
import { checkForUpdate } from "../ops/updates.js";
import { remindSecurity } from "../security/reminder.js";
import { syncDueSources } from "../sources/sources.js";
import { retentionDue, runRetention } from "../audit/retention.js";

/** Alarmregeln jede Minute (KONZEPT.md, Abschnitt 9). */
const ALARM_INTERVAL_MS = 60_000;
/** Postausgang: neue Nachrichten, z.B. Einladungen aus dem Web-Prozess, gehen nach wenigen Sekunden raus. */
const OUTBOX_INTERVAL_MS = 10_000;
/** Löschfrist: stündlich nachsehen, ob der nächtliche Lauf fällig ist (KONZEPT.md, Abschnitt 10). */
const RETENTION_CHECK_MS = 3_600_000;
/** „Update verfügbar“: stündlich nachsehen, ob die letzte Abfrage älter als 24 Stunden ist (KONZEPT.md, Abschnitt 12). */
const UPDATE_INTERVAL_MS = 60 * 60_000;

export interface WorkerDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS"> & Partial<Pick<Config, "PUBLIC_URL" | "UPDATE_CHECK">>;
  logger: Logger;
  vault: Vault;
  fetch?: typeof fetch;
}

export interface RunningWorker {
  workerId: string;
  stop(): Promise<void>;
}

/**
 * Hintergrundprozess: Lebenszeichen, Aufräumen, stündlich Synchronisierung mit Gesundheitsprüfung der Quellen,
 * jede Minute die Alarmregeln (KONZEPT.md, Abschnitt 9) und alle paar Sekunden der Postausgang (E-Mail, SMS).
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
      await purgeTransfers(sql);
      await purgeOutbox(sql);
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

  // Alarmregeln jede Minute, getrennt von der Synchronisierung. Danach gleich den Postausgang leeren.
  let alarming: Promise<void> | null = null;
  const alarms = (): Promise<void> => {
    alarming ??= evaluateAlarms({ sql, vault: deps.vault, logger, publicUrl: config.PUBLIC_URL })
      .then(() => send())
      .catch((error: unknown) => logger.error({ err: error }, "Alarmprüfung fehlgeschlagen"))
      .finally(() => {
        alarming = null;
      });
    return alarming;
  };

  let sending: Promise<void> | null = null;
  const send = (): Promise<void> => {
    sending ??= processOutbox({ sql, vault: deps.vault, logger, fetch: deps.fetch })
      .then(() => undefined)
      .catch((error: unknown) => logger.error({ err: error }, "Postausgang fehlgeschlagen"))
      .finally(() => {
        sending = null;
      });
    return sending;
  };

  // Löschfrist einmal täglich nachts, dabei auch die Monatsabschnitte des Logs im Voraus anlegen.
  let retaining: Promise<void> | null = null;
  const retention = (): Promise<void> => {
    retaining ??= retentionDue(sql)
      .then(async (due) => {
        if (!due) return;
        const result = await runRetention({ sql, logger });
        logger.info(result, "Löschfrist angewendet");
      })
      .catch((error: unknown) => logger.error({ err: error }, "Löschfrist fehlgeschlagen"))
      .finally(() => {
        retaining = null;
      });
    return retaining;
  };

  /** Abgelaufene Punkte der Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17). */
  let reminding: Promise<void> | null = null;
  const reminder = (): Promise<void> => {
    reminding ??= remindSecurity(sql)
      .catch((error: unknown) => logger.error({ err: error }, "Erinnerung der Sicherheits-Übersicht fehlgeschlagen"))
      .finally(() => {
        reminding = null;
      });
    return reminding;
  };

  let updating: Promise<void> | null = null;
  const updates = (): Promise<void> => {
    if (config.UPDATE_CHECK !== true) return Promise.resolve();
    updating ??= checkForUpdate({ sql, logger, fetch: deps.fetch })
      .catch((error: unknown) => logger.error({ err: error }, "Abfrage „Update verfügbar“ fehlgeschlagen"))
      .finally(() => {
        updating = null;
      });
    return updating;
  };

  await heartbeat();
  const timer = setInterval(() => {
    void heartbeat();
    void sync();
  }, config.WORKER_HEARTBEAT_SECONDS * 1000);
  const alarmTimer = setInterval(() => void alarms(), ALARM_INTERVAL_MS);
  const outboxTimer = setInterval(() => void send(), OUTBOX_INTERVAL_MS);
  const retentionTimer = setInterval(() => {
    void retention();
    void reminder();
  }, RETENTION_CHECK_MS);
  const updateTimer = setInterval(() => void updates(), UPDATE_INTERVAL_MS);
  void retention();
  void reminder();
  void sync();
  void alarms();
  void updates();
  logger.info({ workerId }, "Worker gestartet");

  return {
    workerId,
    async stop() {
      clearInterval(timer);
      clearInterval(alarmTimer);
      clearInterval(outboxTimer);
      clearInterval(retentionTimer);
      clearInterval(updateTimer);
      await Promise.all([syncing, alarming, sending, retaining, reminding, updating]);
      await sql`delete from worker_heartbeat where worker_id = ${workerId}`;
      logger.info({ workerId }, "Worker beendet");
    },
  };
}
