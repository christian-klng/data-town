import Fastify from "fastify";
import type { Config } from "../config.js";
import type { Sql } from "../db/client.js";
import { checkHealth } from "../health.js";
import type { Logger } from "../logger.js";

export interface WebDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS">;
  logger: Logger;
}

export function buildServer({ sql, config, logger }: WebDeps) {
  const app = Fastify({ loggerInstance: logger });

  // Coolify fragt alle paar Sekunden ab, das soll das Log nicht füllen.
  app.get("/health", { logLevel: "warn" }, async (_request, reply) => {
    const health = await checkHealth(sql, config, logger);
    return reply.code(health.status === "down" ? 503 : 200).send(health);
  });

  // Platzhalter, bis in M1 die Oberfläche kommt.
  app.get("/", async (_request, reply) => {
    return reply
      .type("text/html; charset=utf-8")
      .send(
        `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>access-one</title></head>` +
          `<body><h1>access-one</h1><p>Version ${escapeHtml(config.APP_VERSION)}</p>` +
          `<p><a href="/health">Gesundheit</a></p></body></html>`,
      );
  });

  return app;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
