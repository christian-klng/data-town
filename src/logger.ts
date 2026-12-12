import { pino, type Logger } from "pino";
import type { Config } from "./config.js";

export type { Logger };

export function createLogger(config: Pick<Config, "LOG_LEVEL" | "APP_VERSION">, role: string): Logger {
  return pino({
    level: config.LOG_LEVEL,
    base: { role, version: config.APP_VERSION },
  });
}
