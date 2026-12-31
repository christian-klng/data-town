import { loadConfig } from "./config.js";
import { rotateMasterKey } from "./crypto/rotate.js";
import { createVault } from "./crypto/vault.js";
import { createDb, type Sql } from "./db/client.js";
import { createLogger, type Logger } from "./logger.js";
import { prepareDatabase } from "./ops/backup.js";
import { createPgTools } from "./ops/pgtools.js";
import { startOperator } from "./operator/operator.js";
import { installOutboundGuard, verifyOutboundGuard } from "./safety/outbound.js";
import { ensureSetupCode } from "./setup/setup.js";
import { buildServer } from "./web/server.js";
import { startWorker } from "./worker/worker.js";

const ROLES = ["web", "worker", "operator"] as const;
type Role = (typeof ROLES)[number];

function parseRole(value: string | undefined): Role {
  const role = value ?? "web";
  if ((ROLES as readonly string[]).includes(role)) return role as Role;
  console.error(`Unbekannte Rolle "${role}". Erlaubt: ${ROLES.join(", ")}`);
  process.exit(2);
}

/** Wartet, bis die Datenbank Verbindungen annimmt (z.B. direkt nach dem Start aller Container). */
async function waitForDatabase(sql: Sql, logger: Logger, attempts = 30, delayMs = 2000): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql`select 1`;
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      logger.warn({ attempt, attempts }, "Datenbank noch nicht erreichbar, neuer Versuch folgt");
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function main(): Promise<void> {
  const role = parseRole(process.argv[2]);
  // Die Betreiber-Sicht ist eigenständig: keine Datenbank, kein Tresor (KONZEPT.md, Abschnitt 12).
  if (role === "operator") return startOperator();

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  const logger = createLogger(config, role);
  // Vor der ersten Verbindung: Betreute Instanzen erreichen nur die eigene Datenbank und das öffentliche Internet.
  const databaseUrl = config.DATA_TOWN_MANAGED ? installOutboundGuard(config.DATABASE_URL).databaseUrl : config.DATABASE_URL;
  const sql = createDb(databaseUrl, { max: role === "web" ? 10 : 5 });
  const vault = createVault(config.DATA_TOWN_MASTER_KEY);

  let stopRole: () => Promise<void> = async () => {};
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Wird beendet");
    try {
      await stopRole();
      await sql.end({ timeout: 5 });
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "Fehler beim Beenden");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  try {
    if (config.DATA_TOWN_MANAGED) await verifyOutboundGuard();
    await waitForDatabase(sql, logger);
    const { applied, schemaVersion, backup, restored } = await prepareDatabase({
      sql,
      logger,
      appVersion: config.APP_VERSION,
      backupDir: config.BACKUP_DIR,
      tools: createPgTools(config.DATABASE_URL, { binDir: config.PG_BIN_DIR }),
      restore: config.DATA_TOWN_RESTORE,
    });
    logger.info({ schemaVersion, newlyApplied: applied.length, backup, restored }, "Datenbank bereit");
    if (config.DATA_TOWN_MASTER_KEY_OLD) {
      await rotateMasterKey({ sql, logger, vault, previous: createVault(config.DATA_TOWN_MASTER_KEY_OLD) });
    }

    if (role === "web") {
      const app = buildServer({ sql, config, logger, vault });
      await app.listen({ host: config.HOST, port: config.PORT });
      await ensureSetupCode(sql, logger);
      stopRole = () => app.close();
    } else {
      const worker = await startWorker({ sql, config, logger, vault });
      stopRole = () => worker.stop();
    }
  } catch (error) {
    logger.fatal({ err: error }, "Start fehlgeschlagen");
    await sql.end({ timeout: 5 }).catch(() => {});
    process.exit(1);
  }
}

void main();
