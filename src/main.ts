import { loadConfig } from "./config.js";
import { createVault } from "./crypto/vault.js";
import { createDb, type Sql } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { createLogger, type Logger } from "./logger.js";
import { ensureSetupCode } from "./setup/setup.js";
import { buildServer } from "./web/server.js";
import { startWorker } from "./worker/worker.js";

const ROLES = ["web", "worker"] as const;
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

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  const logger = createLogger(config, role);
  const sql = createDb(config.DATABASE_URL, { max: role === "web" ? 10 : 5 });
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
    await waitForDatabase(sql, logger);
    const { applied, schemaVersion } = await migrate(sql, { logger });
    logger.info({ schemaVersion, newlyApplied: applied.length }, "Datenbank bereit");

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
