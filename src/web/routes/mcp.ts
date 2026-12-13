import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getUser } from "../../auth/users.js";
import { getMcp } from "../../mcp/mcps.js";
import { buildMcpServer } from "../../mcp/server.js";
import { authenticateAccessToken } from "../../oauth/oauth.js";
import { baseUrl, type AppDeps } from "../context.js";

/**
 * MCP-Endpunkt /mcp/<id> (Streamable HTTP, zustandslos): Jede Anfrage bringt ihr Token mit und bekommt einen
 * eigenen MCP-Server, der nur die erlaubten Werkzeuge kennt.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CORS für Clients, die im Browser laufen (z.B. MCP Inspector). Ohne Cookies, nur mit Token. */
export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "600",
};

function unauthorized(request: FastifyRequest, reply: FastifyReply, deps: AppDeps, id: string, tokenGiven: boolean) {
  const metadata = `${baseUrl(request, deps)}/.well-known/oauth-protected-resource/mcp/${id}`;
  const error = tokenGiven ? ', error="invalid_token", error_description="Token ungültig, abgelaufen oder Zugang gesperrt"' : "";
  return reply
    .code(401)
    .header("www-authenticate", `Bearer realm="data-town", resource_metadata="${metadata}"${error}`)
    .send({ error: tokenGiven ? "invalid_token" : "unauthorized", message: "Anmeldung über OAuth erforderlich." });
}

export function registerMcpRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post<{ Params: { id: string }; Body: unknown }>("/mcp/:id", async (request, reply) => {
    const id = request.params.id.toLowerCase();
    if (!UUID.test(id) || !(await getMcp(deps.sql, id))) return reply.code(404).send({ error: "not_found" });

    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const grant = token ? await authenticateAccessToken(deps.sql, token, id) : null;
    if (!grant) return unauthorized(request, reply, deps, id, Boolean(token));

    const [mcp, user] = await Promise.all([getMcp(deps.sql, id), getUser(deps.sql, grant.userId)]);
    if (!mcp || !user) return unauthorized(request, reply, deps, id, true);

    const server = await buildMcpServer({ ...deps, version: deps.config.APP_VERSION }, { grant, mcp, user });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

    reply.hijack();
    const res = reply.raw;
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.setHeader(name, value);
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, res, request.body);
    } catch (error) {
      deps.logger.error({ err: error }, "MCP-Anfrage fehlgeschlagen");
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Interner Fehler" }, id: null }));
      }
    }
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
