import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appendAudit } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import { getMcp } from "../../mcp/mcps.js";
import { buildMcpServer, type McpCall } from "../../mcp/server.js";
import { authenticateAccessToken } from "../../oauth/oauth.js";
import { networkAllowed, networkMessage } from "../../safety/networks.js";
import { baseUrl, type AppDeps } from "../context.js";

/**
 * MCP-Endpunkt /mcp/<id> (Streamable HTTP, zustandslos): Jede Anfrage bringt ihr Token mit und bekommt einen
 * eigenen MCP-Server, der nur die erlaubten Werkzeuge kennt.
 *
 * Protokoll: 2026-07-28 (Version und Fähigkeiten in jeder Anfrage) und für ältere Clients 2025-11-25 und früher
 * (initialize), beides über createMcpHandler aus dem SDK v2, ohne Sitzungen. Die Kopfzeilen Mcp-Method und
 * Mcp-Name prüft das SDK gegen den Inhalt. Rechte, Log und Not-Aus richten sich nur nach Token und Inhalt.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CORS für Clients, die im Browser laufen (z.B. MCP Inspector). Ohne Cookies, nur mit Token. */
export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "600",
};

/** Schlüssel, unter dem der geprüfte Aufruf im AuthInfo des SDK an die Fabrik geht. */
const CALL_KEY = "dataTownCall";

const META_PREFIX = "io.modelcontextprotocol/";

function unauthorized(request: FastifyRequest, reply: FastifyReply, deps: AppDeps, id: string, tokenGiven: boolean) {
  const metadata = `${baseUrl(request, deps)}/.well-known/oauth-protected-resource/mcp/${id}`;
  const error = tokenGiven ? ', error="invalid_token", error_description="Token ungültig, abgelaufen oder Zugang gesperrt"' : "";
  return reply
    .code(401)
    .header("www-authenticate", `Bearer realm="data-town", resource_metadata="${metadata}"${error}`)
    .send({ error: tokenGiven ? "invalid_token" : "unauthorized", message: "Anmeldung über OAuth erforderlich." });
}

function text(value: unknown, max = 80): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

/**
 * Was der Client über sich und das Protokoll sagt, fürs Betriebslog (nicht fürs Protokoll, siehe KONZEPT.md 13).
 * Die Angaben sind selbst gemeldet und steuern nichts.
 */
export function protocolInfo(headers: FastifyRequest["headers"], body: unknown) {
  const message = (typeof body === "object" && body !== null ? body : {}) as { method?: unknown; params?: unknown };
  const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Record<string, unknown>;
  const meta = (typeof params._meta === "object" && params._meta !== null ? params._meta : {}) as Record<string, unknown>;
  const modern = typeof meta[`${META_PREFIX}protocolVersion`] === "string";
  const clientInfo = (modern ? meta[`${META_PREFIX}clientInfo`] : params.clientInfo) as { name?: unknown; version?: unknown } | undefined;
  const header = headers["mcp-protocol-version"];
  return {
    method: text(message.method),
    era: modern ? ("2026" as const) : ("2025" as const),
    protocolVersion: modern
      ? text(meta[`${META_PREFIX}protocolVersion`])
      : message.method === "initialize"
        ? text(params.protocolVersion)
        : text(Array.isArray(header) ? header[0] : header),
    clientName: text(clientInfo?.name),
    clientVersion: text(clientInfo?.version),
  };
}

export function registerMcpRoutes(app: FastifyInstance, deps: AppDeps): void {
  // Ein Handler für alle MCPs: Die Fabrik baut pro Anfrage einen Server aus dem geprüften Aufruf.
  const handler = createMcpHandler(
    async ({ authInfo }) => {
      const call = authInfo?.extra?.[CALL_KEY] as McpCall | undefined;
      if (!call) throw new Error("MCP-Anfrage ohne geprüftes Token");
      return buildMcpServer({ ...deps, version: deps.config.APP_VERSION }, call);
    },
    {
      legacy: "stateless",
      responseMode: "json",
      logger: {
        debug: (...args: unknown[]) => deps.logger.debug({ sdk: args }, "MCP-SDK"),
        warn: (...args: unknown[]) => deps.logger.warn({ sdk: args }, "MCP-SDK"),
      },
      onerror: (error) => deps.logger.warn({ err: error }, "MCP-Anfrage abgelehnt oder fehlgeschlagen"),
    },
  );
  const node = toNodeHandler(handler, { onerror: (error) => deps.logger.error({ err: error }, "MCP-Anfrage fehlgeschlagen") });

  app.post<{ Params: { id: string }; Body: unknown }>("/mcp/:id", async (request, reply) => {
    const id = request.params.id.toLowerCase();
    const target = UUID.test(id) ? await getMcp(deps.sql, id) : null;
    if (!target) return reply.code(404).send({ error: "not_found" });

    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const grant = token ? await authenticateAccessToken(deps.sql, token, id) : null;

    // Netz zuerst, auch ohne gültiges Token. Ins Protokoll kommt nur, was ein gültiges Token hatte, sonst könnte
    // jeder das Protokoll füllen.
    if (!networkAllowed(target.allowedNetworks, request.ip)) {
      if (grant) {
        const owner = await getUser(deps.sql, grant.userId);
        await appendAudit(deps.sql, {
          category: "mcp",
          action: "mcp.network_blocked",
          actorUserId: grant.userId,
          actorLabel: owner ? userLabel(owner) : "System",
          targetType: "mcp",
          targetId: id,
          details: { mcp: target.name, client: grant.clientName, outcome: "blocked", reason: "network_not_allowed" },
        });
      }
      return reply.code(403).send({ error: "network_not_allowed", message: networkMessage(request.ip) });
    }
    if (!grant) return unauthorized(request, reply, deps, id, Boolean(token));

    const [mcp, user] = await Promise.all([getMcp(deps.sql, id), getUser(deps.sql, grant.userId)]);
    if (!mcp || !user) return unauthorized(request, reply, deps, id, true);

    // Betriebslog: welche Protokollversion die Clients sprechen. Ausführlich nur beim Verbindungsaufbau
    // (initialize, server/discover) und bei 2026-Anfragen, sonst nur auf Debug-Stufe.
    const info = protocolInfo(request.headers, request.body);
    const verbose = info.era === "2026" || info.method === "initialize" || info.method === "server/discover";
    deps.logger[verbose ? "info" : "debug"]({ mcp: id, client: grant.clientName, ...info }, "MCP-Anfrage");

    const call: McpCall = { grant, mcp, user, baseUrl: baseUrl(request, deps) };
    const auth: AuthInfo = { token, clientId: grant.clientId, scopes: [], extra: { [CALL_KEY]: call } };

    reply.hijack();
    const res = reply.raw;
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value);
    // Immer überschreiben: Nur dieser Weg darf dem SDK einen Aufruf mitgeben.
    await node(Object.assign(request.raw, { auth }), res, request.body);
  });

  // Zustandslos: kein Ereignis-Stream und keine Sitzungen zum Beenden.
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header("allow", "POST")
      .send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp/:id", notAllowed);
  app.delete("/mcp/:id", notAllowed);
}
