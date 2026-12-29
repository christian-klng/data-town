import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyBaseLogger } from "fastify";
import { checkHealth } from "../health.js";
import { requireHttps } from "../safety/https.js";
import { baseUrl, type AppDeps } from "./context.js";
import { registerAccountRoutes } from "./routes/account.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAlarmRoutes } from "./routes/alarms.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCityRoutes } from "./routes/city.js";
import { registerAreaRoutes } from "./routes/areas.js";
import { registerGrantRoutes } from "./routes/grants.js";
import { registerDatabaseRoutes } from "./routes/databases.js";
import { registerMailRoutes } from "./routes/mail.js";
import { CORS_HEADERS, registerMcpRoutes } from "./routes/mcp.js";
import { registerMcpAdminRoutes } from "./routes/mcps.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import { registerOAuthSourceRoutes } from "./routes/oauth-sources.js";
import { registerProbeRoutes } from "./routes/probe.js";
import { registerSafetyRoutes } from "./routes/safety.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerSourceRoutes } from "./routes/sources.js";
import { registerSetupRoutes } from "./routes/setup.js";
import { registerStatusRoutes } from "./routes/status.js";
import { registerTransferRoutes } from "./routes/transfers.js";
import { registerTransparencyRoutes } from "./routes/transparency.js";

export type { AppDeps } from "./context.js";

/** Gebaute Oberfläche (vite build). Aus src/web und dist/web zeigt der Pfad auf dist/ui. */
export const defaultUiDir = fileURLToPath(new URL("../../dist/ui", import.meta.url));

/** Schnittstellen für KI-Clients (OAuth und MCP). */
const CLIENT_API_PREFIXES = ["/mcp/", "/.well-known/", "/oauth/register", "/oauth/token", "/oauth/revoke", "/dateien/"];

export function buildServer(deps: AppDeps, options: { uiDir?: string } = {}) {
  // Hinter Coolify (Traefik) kommen Protokoll, Host und Client-Adresse über X-Forwarded-*. Vertraut wird nur dem
  // direkten Gegenüber: Es zählt die Adresse, die der Proxy selbst gesehen hat, nicht was der Client davor einträgt.
  const app = Fastify({ loggerInstance: deps.logger as FastifyBaseLogger, trustProxy: (_address, hop) => hop === 0 });

  requireHttps(app);

  void app.register(fastifyCookie);

  // Der Token-Endpunkt bekommt Formulardaten (OAuth-Standard).
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // Schnittstellen für KI-Clients: ohne Cookies, mit Token oder öffentlich. Sie dürfen von überall aufgerufen
  // werden (CORS), der Schutz gegen Cross-Site-Anfragen der Oberfläche gilt für sie nicht.
  const isClientApi = (url: string) => CLIENT_API_PREFIXES.some((prefix) => url.startsWith(prefix));
  app.addHook("onRequest", async (request, reply) => {
    if (!isClientApi(request.url)) return;
    void reply.headers(CORS_HEADERS);
    if (request.method === "OPTIONS") await reply.code(204).send();
  });

  // Schutz gegen Cross-Site-Anfragen: Ändernde Anfragen müssen von der eigenen Adresse kommen.
  app.addHook("onRequest", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method) || isClientApi(request.url)) return;
    const expected = new URL(baseUrl(request, deps)).origin;
    if (request.headers.origin !== expected) {
      await reply.code(403).send({ error: "origin", message: "Anfrage von fremder Herkunft abgelehnt." });
    }
  });

  // Coolify fragt alle paar Sekunden ab, das soll das Log nicht füllen.
  app.get("/health", { logLevel: "warn" }, async (_request, reply) => {
    const health = await checkHealth(deps.sql, deps.config, deps.logger);
    return reply.code(health.status === "down" ? 503 : 200).send(health);
  });

  registerStatusRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerSetupRoutes(app, deps);
  registerAccountRoutes(app, deps);
  registerAdminRoutes(app, deps);
  registerSourceRoutes(app, deps);
  registerProbeRoutes(app, deps);
  registerMailRoutes(app, deps);
  registerDatabaseRoutes(app, deps);
  registerOAuthSourceRoutes(app, deps);
  registerMcpAdminRoutes(app, deps);
  registerGrantRoutes(app, deps);
  registerAreaRoutes(app, deps);
  registerSafetyRoutes(app, deps);
  registerAlarmRoutes(app, deps);
  registerTransparencyRoutes(app, deps);
  registerSecurityRoutes(app, deps);
  registerCityRoutes(app, deps);
  registerOAuthRoutes(app, deps);
  registerMcpRoutes(app, deps);
  registerTransferRoutes(app, deps);

  const uiDir = options.uiDir ?? defaultUiDir;
  const hasUi = existsSync(`${uiDir}/index.html`);
  if (hasUi) {
    // Liest bei jeder Anfrage von der Platte; fehlende Dateien landen im NotFound-Handler unten.
    void app.register(fastifyStatic, { root: uiDir, index: false });
    // Die Startseite ist ein Verzeichnis, das der Dateiserver ablehnen würde.
    app.get("/", (_request, reply) => reply.type("text/html; charset=utf-8").sendFile("index.html"));
  }

  // Alles, was keine Schnittstelle ist, liefert die Oberfläche aus (sie kümmert sich selbst um die Pfade).
  app.setNotFoundHandler(async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    // Fehlende Bundle-Dateien (z.B. alter Browser-Tab nach einem Update) nicht mit der Oberfläche beantworten.
    const isApiOrAsset = ["/api/", "/auth/", "/assets/", "/mcp/", "/.well-known/", "/dateien/"].some((prefix) => path.startsWith(prefix));
    if (request.method !== "GET" || isApiOrAsset) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!hasUi) {
      return reply
        .type("text/html; charset=utf-8")
        .send(`<!doctype html><html lang="de"><meta charset="utf-8"><title>data-town</title>` +
          `<p>data-town ${escapeHtml(deps.config.APP_VERSION)} – Oberfläche nicht gebaut (npm run build).</p></html>`);
    }
    return reply.type("text/html; charset=utf-8").sendFile("index.html");
  });

  return app;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
