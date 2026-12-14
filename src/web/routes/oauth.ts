import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { appendAudit, appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { getMcp, listMcps } from "../../mcp/mcps.js";
import { isCimdClientId, resolveClient, safeMetadataFetcher } from "../../oauth/cimd.js";
import {
  approveRequest,
  authenticateClient,
  createAuthorizationRequest,
  deleteAuthorizationRequest,
  exchangeCode,
  getAuthorizationRequest,
  OAuthError,
  redirectUriMatches,
  refreshTokens,
  registerClient,
  revokeByToken,
  SCOPE,
  type OAuthClient,
} from "../../oauth/oauth.js";
import { baseUrl, currentSession, firstIssue, type AppDeps } from "../context.js";

/**
 * OAuth für KI-Clients nach der MCP-Autorisierung:
 * - /.well-known/oauth-protected-resource/mcp/<id>  (RFC 9728) – wo man sich für diesen MCP anmeldet
 * - /.well-known/oauth-authorization-server         (RFC 8414) – Adressen des OAuth-Servers
 * - Clients weisen sich per Client ID Metadata Document aus (client_id = HTTPS-Adresse, siehe oauth/cimd.ts)
 *   oder registrieren sich selbst (veraltet seit MCP 2026-07-28, bleibt für ältere Clients)
 * - /oauth/register  Selbst-Registrierung · /oauth/authorize  Anmeldung und Zustimmung
 * - /oauth/token     Tokens · /oauth/revoke  Widerruf
 * Die Zustimmung selbst zeigt die Oberfläche unter /oauth/freigabe, die Schnittstellen dafür unter /api/oauth.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Adresse eines MCP, zugleich die resource im Sinne von RFC 8707. */
export function mcpUrl(base: string, mcpId: string): string {
  return `${base}/mcp/${mcpId}`;
}

/** resource-Parameter → MCP-Kennung. undefined = nicht angegeben, null = ungültig. */
export function parseResource(base: string, resource: unknown): string | null | undefined {
  if (resource === undefined || resource === "") return undefined;
  if (typeof resource !== "string") return null;
  const prefix = `${base}/mcp/`;
  if (!resource.startsWith(prefix)) return null;
  const id = resource.slice(prefix.length).replace(/\/+$/, "");
  return UUID.test(id) ? id.toLowerCase() : null;
}

export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    service_documentation: `${base}/`,
  };
}

function oauthError(reply: FastifyReply, error: OAuthError) {
  return reply
    .code(error.status)
    .header("cache-control", "no-store")
    .send({ error: error.code, error_description: error.message });
}

/** Fehler, bei denen nicht an den Client zurückgeleitet werden darf (Client oder redirect_uri unbekannt). */
function errorPage(reply: FastifyReply, base: string, reason: string) {
  return reply.redirect(`${base}/oauth/fehler?grund=${encodeURIComponent(reason)}`);
}

function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.toString();
}

/** Client-Anmeldung aus Basic-Header oder Formular. */
function clientCredentials(request: FastifyRequest, body: Record<string, unknown>) {
  const header = request.headers.authorization;
  if (header?.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const index = decoded.indexOf(":");
    if (index > 0) {
      return {
        clientId: decodeURIComponent(decoded.slice(0, index)),
        clientSecret: decodeURIComponent(decoded.slice(index + 1)),
      };
    }
  }
  return {
    clientId: typeof body.client_id === "string" ? body.client_id : undefined,
    clientSecret: typeof body.client_secret === "string" ? body.client_secret : undefined,
  };
}

const decisionSchema = z.object({
  approve: z.boolean(),
  mcpId: z.uuid("Bitte einen MCP auswählen.").optional(),
});

export function registerOAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const fetchMetadata = deps.clientMetadataFetch ?? safeMetadataFetcher();

  // ---- Metadaten --------------------------------------------------------------------------------------------

  app.get<{ Params: { id: string } }>("/.well-known/oauth-protected-resource/mcp/:id", async (request, reply) => {
    const base = baseUrl(request, deps);
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    return reply.send({
      resource: mcpUrl(base, request.params.id.toLowerCase()),
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
      resource_name: "data-town",
    });
  });

  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    app.get(path, async (request, reply) => reply.send(authorizationServerMetadata(baseUrl(request, deps))));
  }

  // ---- Selbst-Registrierung -----------------------------------------------------------------------------------

  app.post<{ Body: unknown }>("/oauth/register", async (request, reply) => {
    try {
      const client = await registerClient(deps.sql, (request.body ?? {}) as Record<string, unknown>);
      deps.logger.info({ clientId: client.client_id, name: client.client_name }, "KI-Client registriert");
      return reply.code(201).header("cache-control", "no-store").send(client);
    } catch (error) {
      if (error instanceof OAuthError) return oauthError(reply, error);
      throw error;
    }
  });

  // ---- Autorisierung ------------------------------------------------------------------------------------------

  app.get<{ Querystring: Record<string, string | undefined> }>("/oauth/authorize", async (request, reply) => {
    const base = baseUrl(request, deps);
    const q = request.query;
    let client: OAuthClient | null = null;
    if (q.client_id) {
      try {
        client = await resolveClient(deps.sql, q.client_id, { fetcher: fetchMetadata, fresh: true });
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        deps.logger.warn({ clientId: q.client_id.slice(0, 300), reason: error.message }, "Client-Dokument abgelehnt");
        return errorPage(reply, base, "client_metadata");
      }
    }
    if (!client) return errorPage(reply, base, "client");

    let redirectUri = q.redirect_uri;
    if (!redirectUri && client.redirectUris.length === 1) redirectUri = client.redirectUris[0];
    if (!redirectUri || !client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri!))) {
      return errorPage(reply, base, "redirect_uri");
    }
    const fail = (error: string, description: string) =>
      reply.redirect(redirectWith(redirectUri!, { error, error_description: description, state: q.state, iss: base }));

    if (q.response_type !== "code") return fail("unsupported_response_type", "Nur response_type=code wird unterstützt.");
    if (!q.code_challenge || q.code_challenge_method !== "S256") {
      return fail("invalid_request", "PKCE mit code_challenge_method=S256 ist Pflicht.");
    }
    const mcpId = parseResource(base, q.resource);
    if (mcpId === null) return fail("invalid_target", "resource ist keine MCP-Adresse dieser Instanz.");

    const id = await createAuthorizationRequest(deps.sql, {
      clientId: client.id,
      redirectUri,
      state: q.state ?? null,
      codeChallenge: q.code_challenge,
      scope: q.scope ?? null,
      mcpId: mcpId ?? null,
    });
    return reply.redirect(`${base}/oauth/freigabe?anfrage=${encodeURIComponent(id)}`);
  });

  /** Für die Zustimmungsseite: Wer fragt, für welchen MCP? Verlangt eine Anmeldung in der App. */
  app.get<{ Params: { id: string } }>("/api/oauth/requests/:id", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const pending = await getAuthorizationRequest(deps.sql, request.params.id);
    if (!pending) {
      return reply.code(404).send({ error: "expired", message: "Die Anfrage ist abgelaufen. Bitte im KI-Werkzeug neu verbinden." });
    }
    const own = (await listMcps(deps.sql, { userId: session.user.id })).filter((mcp) => mcp.status === "active");
    let problem: string | null = null;
    if (pending.mcpId) {
      const target = await getMcp(deps.sql, pending.mcpId);
      if (!target || target.userId !== session.user.id) {
        problem = "Dieser MCP gehört nicht zu Ihrem Konto. Bitte mit dem richtigen Konto anmelden.";
      } else if (target.status !== "active") {
        problem = target.status === "pending" ? "Dieser MCP wartet noch auf die Freigabe." : "Dieser MCP ist gesperrt.";
      }
    } else if (own.length === 0) {
      problem = "Für Ihr Konto gibt es keinen aktiven MCP. Ein Admin kann Ihnen einen einrichten.";
    }
    return reply.send({
      client: {
        name: pending.clientName,
        redirectHost: new URL(pending.redirectUri).host,
        // Bei CIMD steht die Domain fest (das Dokument kam per HTTPS von dort). Bei Selbst-Registrierung nicht.
        domain: isCimdClientId(pending.clientId) ? new URL(pending.clientId).hostname : null,
        localRedirect: ["localhost", "127.0.0.1", "[::1]"].includes(new URL(pending.redirectUri).hostname),
      },
      mcp: pending.mcpId ? (own.find((mcp) => mcp.id === pending.mcpId) ?? null) : null,
      mcps: pending.mcpId ? [] : own,
      user: { email: session.user.email, displayName: session.user.displayName },
      problem,
    });
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/oauth/requests/:id/decision", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const parsed = decisionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const base = baseUrl(request, deps);
    const pending = await getAuthorizationRequest(deps.sql, request.params.id);
    if (!pending) {
      return reply.code(404).send({ error: "expired", message: "Die Anfrage ist abgelaufen. Bitte im KI-Werkzeug neu verbinden." });
    }

    if (!parsed.data.approve) {
      await deleteAuthorizationRequest(deps.sql, request.params.id);
      return reply.send({
        redirectTo: redirectWith(pending.redirectUri, { error: "access_denied", state: pending.state, iss: base }),
      });
    }

    const mcpId = pending.mcpId ?? parsed.data.mcpId;
    if (!mcpId) return reply.code(400).send({ error: "invalid", message: "Bitte einen MCP auswählen." });
    const mcp = await getMcp(deps.sql, mcpId);
    if (!mcp || mcp.userId !== session.user.id || mcp.status !== "active") {
      return reply.code(403).send({ error: "forbidden", message: "Dieser MCP ist für Ihr Konto nicht verfügbar." });
    }

    const result = await deps.sql.begin(async (tx) => {
      // Jede Anfrage gilt nur einmal.
      if (!(await deleteAuthorizationRequest(tx, request.params.id))) return null;
      const approved = await approveRequest(tx, pending, { mcpId: mcp.id, userId: session.user.id });
      await appendAuditTx(tx, {
        category: "mcp",
        action: "mcp.connected",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "mcp",
        targetId: mcp.id,
        details: {
          mcp: mcp.name,
          client: pending.clientName,
          redirectHost: new URL(pending.redirectUri).host,
          renewed: approved.reused,
        },
      });
      return approved;
    });
    if (!result) return reply.code(409).send({ error: "used", message: "Diese Anfrage wurde schon beantwortet." });
    return reply.send({ redirectTo: redirectWith(pending.redirectUri, { code: result.code, state: pending.state, iss: base }) });
  });

  // ---- Tokens ---------------------------------------------------------------------------------------------------

  app.post<{ Body: unknown }>("/oauth/token", async (request, reply) => {
    const base = baseUrl(request, deps);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const str = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : undefined);
    try {
      const client: OAuthClient = await authenticateClient(deps.sql, clientCredentials(request, body));
      const resourceMcpId = parseResource(base, str("resource"));
      if (resourceMcpId === null) throw new OAuthError("invalid_target", "resource ist keine MCP-Adresse dieser Instanz.");

      if (str("grant_type") === "authorization_code") {
        const { tokens } = await deps.sql.begin((tx) =>
          exchangeCode(tx, client, {
            code: str("code"),
            redirectUri: str("redirect_uri"),
            codeVerifier: str("code_verifier"),
            resourceMcpId,
          }),
        );
        return reply.header("cache-control", "no-store").send(tokens);
      }
      if (str("grant_type") === "refresh_token") {
        const result = await deps.sql.begin((tx) =>
          refreshTokens(tx, client, { refreshToken: str("refresh_token"), resourceMcpId }),
        );
        if ("reuse" in result) {
          await appendAudit(deps.sql, {
            category: "mcp",
            action: "mcp.token_reuse",
            actorUserId: result.reuse?.userId ?? null,
            actorLabel: client.name ?? client.id,
            targetType: "mcp",
            targetId: result.reuse?.mcpId ?? null,
            details: { client: client.name, mcp: result.reuse?.mcpName ?? null },
          });
          throw new OAuthError("invalid_grant", "refresh_token wurde schon verwendet. Die Verbindung ist getrennt.");
        }
        return reply.header("cache-control", "no-store").send(result.tokens);
      }
      throw new OAuthError("unsupported_grant_type", "Unterstützt: authorization_code, refresh_token.");
    } catch (error) {
      if (error instanceof OAuthError) return oauthError(reply, error);
      throw error;
    }
  });

  app.post<{ Body: unknown }>("/oauth/revoke", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const client = await authenticateClient(deps.sql, clientCredentials(request, body));
      const token = typeof body.token === "string" ? body.token : "";
      const grantId = token ? await revokeByToken(deps.sql, client, token) : null;
      if (grantId) {
        const [row] = await deps.sql<{ mcp_id: string; user_id: string; name: string }[]>`
          select g.mcp_id, g.user_id, m.name from oauth_grants g join mcps m on m.id = g.mcp_id where g.id = ${grantId}`;
        await appendAudit(deps.sql, {
          category: "mcp",
          action: "mcp.disconnected",
          actorUserId: row?.user_id ?? null,
          actorLabel: client.name ?? client.id,
          targetType: "mcp",
          targetId: row?.mcp_id ?? null,
          details: { mcp: row?.name ?? null, client: client.name, by: "client" },
        });
      }
      // RFC 7009: auch bei unbekanntem Token 200.
      return reply.send({});
    } catch (error) {
      if (error instanceof OAuthError) return oauthError(reply, error);
      throw error;
    }
  });
}
