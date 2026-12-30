import { createHash, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import type { AnySql } from "../auth/users.js";
import { randomToken, sha256Hex } from "../crypto/tokens.js";

/**
 * Eigener OAuth-Server für KI-Clients (MCP-Autorisierung):
 * - Selbst-Registrierung der Clients (RFC 7591), keine Liste erlaubter Clients,
 * - Authorization Code mit PKCE (S256 Pflicht),
 * - Tokens gelten nur für genau einen MCP (resource, RFC 8707),
 * - Erneuerungs-Tokens rotieren; ein zweimal vorgelegtes beendet die Verbindung.
 * In der Datenbank stehen nur Hashes der Tokens und Codes.
 */

export const ACCESS_TOKEN_SECONDS = 3600;
export const REFRESH_TOKEN_DAYS = 30;
const REQUEST_MINUTES = 10;
const CODE_MINUTES = 10;
export const SCOPE = "mcp";

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// ---- Clients ----------------------------------------------------------------------------------------------------

export interface OAuthClient {
  id: string;
  name: string | null;
  redirectUris: string[];
  authMethod: "none" | "client_secret_post" | "client_secret_basic";
  secretHash: string | null;
}

const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "about:", "blob:"]);

function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** Erlaubt: https, http nur auf dem eigenen Rechner, eigene Schemata von Desktop-Apps (z.B. cursor://). */
export function validateRedirectUri(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `Ungültige redirect_uri: ${value}`;
  }
  if (url.hash) return "redirect_uri darf kein Fragment enthalten.";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") return isLoopback(url) ? null : "http ist nur für localhost erlaubt.";
  if (BLOCKED_SCHEMES.has(url.protocol)) return `Schema ${url.protocol} ist nicht erlaubt.`;
  return null;
}

/** Vergleich nach RFC 8252: Bei http auf localhost darf der Port abweichen, sonst exakt gleich. */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    if (a.protocol !== "http:" || b.protocol !== "http:" || !isLoopback(a) || !isLoopback(b)) return false;
    return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export interface RegistrationInput {
  redirect_uris?: unknown;
  client_name?: unknown;
  token_endpoint_auth_method?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  [key: string]: unknown;
}

export async function registerClient(sql: AnySql, input: RegistrationInput) {
  const redirectUris = input.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris fehlt oder ist leer.");
  }
  for (const uri of redirectUris) {
    const problem = typeof uri === "string" && uri.length <= 2000 ? validateRedirectUri(uri) : "Ungültige redirect_uri.";
    if (problem) throw new OAuthError("invalid_redirect_uri", problem);
  }
  const method = (input.token_endpoint_auth_method ?? "none") as string;
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    throw new OAuthError("invalid_client_metadata", `token_endpoint_auth_method ${method} wird nicht unterstützt.`);
  }
  const grantTypes = (input.grant_types ?? ["authorization_code", "refresh_token"]) as unknown;
  if (!Array.isArray(grantTypes) || grantTypes.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
    throw new OAuthError("invalid_client_metadata", "Unterstützt werden nur authorization_code und refresh_token.");
  }
  const name = typeof input.client_name === "string" ? input.client_name.trim().slice(0, 200) || null : null;

  const id = `dtc_${randomToken(18)}`;
  const secret = method === "none" ? null : randomToken(32);
  const metadata = Object.fromEntries(
    ["client_uri", "logo_uri", "software_id", "software_version", "scope"]
      .filter((key) => typeof input[key] === "string")
      .map((key) => [key, String(input[key]).slice(0, 500)]),
  );
  await sql`
    insert into oauth_clients (id, secret_hash, name, redirect_uris, token_endpoint_auth_method, metadata)
    values (${id}, ${secret ? sha256Hex(secret) : null}, ${name}, ${sql.json(redirectUris as string[])}, ${method},
      ${sql.json(metadata as postgres.JSONValue)})`;
  return {
    client_id: id,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name ?? undefined,
    redirect_uris: redirectUris as string[],
    token_endpoint_auth_method: method,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    ...metadata,
  };
}

export async function getClient(sql: AnySql, id: string): Promise<OAuthClient | null> {
  const [row] = await sql<
    { id: string; name: string | null; redirect_uris: string[]; token_endpoint_auth_method: OAuthClient["authMethod"]; secret_hash: string | null }[]
  >`select id, name, redirect_uris, token_endpoint_auth_method, secret_hash from oauth_clients where id = ${id}`;
  return row
    ? { id: row.id, name: row.name, redirectUris: row.redirect_uris, authMethod: row.token_endpoint_auth_method, secretHash: row.secret_hash }
    : null;
}

/** Prüft die Anmeldung des Clients am Token-Endpunkt. */
export async function authenticateClient(
  sql: AnySql,
  input: { clientId?: string; clientSecret?: string },
): Promise<OAuthClient> {
  if (!input.clientId) throw new OAuthError("invalid_client", "client_id fehlt.", 401);
  const client = await getClient(sql, input.clientId);
  if (!client) throw new OAuthError("invalid_client", "Unbekannter Client.", 401);
  if (client.secretHash) {
    const given = Buffer.from(sha256Hex(input.clientSecret ?? ""));
    if (!timingSafeEqual(given, Buffer.from(client.secretHash))) {
      throw new OAuthError("invalid_client", "Client-Anmeldung fehlgeschlagen.", 401);
    }
  }
  return client;
}

// ---- Autorisierung ------------------------------------------------------------------------------------------------

export interface PendingRequest {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scope: string | null;
  mcpId: string | null;
}

export async function createAuthorizationRequest(
  sql: AnySql,
  input: Omit<PendingRequest, "clientName">,
): Promise<string> {
  const id = randomToken(24);
  await sql`
    insert into oauth_requests (id_hash, client_id, redirect_uri, state, code_challenge, scope, mcp_id, expires_at)
    values (${sha256Hex(id)}, ${input.clientId}, ${input.redirectUri}, ${input.state}, ${input.codeChallenge},
      ${input.scope}, ${input.mcpId}, now() + make_interval(mins => ${REQUEST_MINUTES}))`;
  return id;
}

export async function getAuthorizationRequest(sql: AnySql, id: string): Promise<PendingRequest | null> {
  const [row] = await sql<
    { client_id: string; name: string | null; redirect_uri: string; state: string | null; code_challenge: string; scope: string | null; mcp_id: string | null }[]
  >`
    select r.client_id, c.name, r.redirect_uri, r.state, r.code_challenge, r.scope, r.mcp_id
    from oauth_requests r join oauth_clients c on c.id = r.client_id
    where r.id_hash = ${sha256Hex(id)} and r.expires_at > now()`;
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientName: row.name,
    redirectUri: row.redirect_uri,
    state: row.state,
    codeChallenge: row.code_challenge,
    scope: row.scope,
    mcpId: row.mcp_id,
  };
}

export async function deleteAuthorizationRequest(sql: AnySql, id: string): Promise<boolean> {
  const result = await sql`delete from oauth_requests where id_hash = ${sha256Hex(id)}`;
  return result.count === 1;
}

/** Zustimmung: Verbindung anlegen (oder die bestehende desselben Clients weiterverwenden) und Code ausgeben. */
export async function approveRequest(
  tx: AnySql,
  request: PendingRequest,
  input: { mcpId: string; userId: string },
): Promise<{ code: string; grantId: string; reused: boolean }> {
  const [existing] = await tx<{ id: string }[]>`
    select id from oauth_grants
    where client_id = ${request.clientId} and mcp_id = ${input.mcpId} and user_id = ${input.userId} and revoked_at is null
    limit 1`;
  let grantId = existing?.id;
  if (!grantId) {
    const [row] = await tx<{ id: string }[]>`
      insert into oauth_grants (client_id, mcp_id, user_id, scope)
      values (${request.clientId}, ${input.mcpId}, ${input.userId}, ${SCOPE})
      returning id`;
    grantId = row!.id;
  }
  const code = randomToken(32);
  await tx`
    insert into oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at)
    values (${sha256Hex(code)}, ${grantId}, ${request.redirectUri}, ${request.codeChallenge},
      now() + make_interval(mins => ${CODE_MINUTES}))`;
  return { code, grantId, reused: Boolean(existing) };
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// ---- Tokens ----------------------------------------------------------------------------------------------------

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface GrantInfo {
  grantId: string;
  clientId: string;
  clientName: string | null;
  mcpId: string;
  mcpName: string;
  userId: string;
}

async function issueTokens(tx: AnySql, grantId: string): Promise<TokenResponse> {
  const access = `dta_${randomToken(32)}`;
  const refresh = `dtr_${randomToken(32)}`;
  await tx`
    insert into oauth_tokens (token_hash, grant_id, kind, expires_at) values
      (${sha256Hex(access)}, ${grantId}, 'access', now() + make_interval(secs => ${ACCESS_TOKEN_SECONDS})),
      (${sha256Hex(refresh)}, ${grantId}, 'refresh', now() + make_interval(days => ${REFRESH_TOKEN_DAYS}))`;
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_SECONDS, refresh_token: refresh, scope: SCOPE };
}

/** Prüft, ob die Verbindung noch gilt: nicht widerrufen, MCP aktiv, Person aktiv. */
export async function usableGrant(tx: AnySql, grantId: string): Promise<GrantInfo | null> {
  const [row] = await tx<
    { id: string; client_id: string; client_name: string | null; mcp_id: string; mcp_name: string; user_id: string }[]
  >`
    select g.id, g.client_id, c.name as client_name, g.mcp_id, m.name as mcp_name, g.user_id
    from oauth_grants g
      join mcps m on m.id = g.mcp_id
      join users u on u.id = g.user_id
      join oauth_clients c on c.id = g.client_id
    where g.id = ${grantId} and g.revoked_at is null and m.status = 'active' and u.active and m.user_id = g.user_id`;
  return row
    ? { grantId: row.id, clientId: row.client_id, clientName: row.client_name, mcpId: row.mcp_id, mcpName: row.mcp_name, userId: row.user_id }
    : null;
}

export async function exchangeCode(
  tx: AnySql,
  client: OAuthClient,
  input: { code?: string; redirectUri?: string; codeVerifier?: string; resourceMcpId?: string | null },
): Promise<{ tokens: TokenResponse; grant: GrantInfo }> {
  if (!input.code || !input.codeVerifier) throw new OAuthError("invalid_request", "code und code_verifier sind Pflicht.");
  const [row] = await tx<{ grant_id: string; redirect_uri: string; code_challenge: string; client_id: string; expires_at: Date }[]>`
    delete from oauth_codes c using oauth_grants g
    where c.code_hash = ${sha256Hex(input.code)} and g.id = c.grant_id
    returning c.grant_id, c.redirect_uri, c.code_challenge, g.client_id, c.expires_at`;
  if (!row || row.expires_at < new Date()) throw new OAuthError("invalid_grant", "Der Code ist ungültig oder abgelaufen.");
  if (row.client_id !== client.id) throw new OAuthError("invalid_grant", "Der Code gehört zu einem anderen Client.");
  if (input.redirectUri !== undefined && input.redirectUri !== row.redirect_uri) {
    throw new OAuthError("invalid_grant", "redirect_uri stimmt nicht.");
  }
  if (pkceChallenge(input.codeVerifier) !== row.code_challenge) {
    throw new OAuthError("invalid_grant", "code_verifier stimmt nicht (PKCE).");
  }
  const grant = await usableGrant(tx, row.grant_id);
  if (!grant) throw new OAuthError("invalid_grant", "Der Zugang ist gesperrt oder wurde getrennt.");
  if (input.resourceMcpId && input.resourceMcpId !== grant.mcpId) {
    throw new OAuthError("invalid_target", "Der Code gilt für einen anderen MCP.");
  }
  return { tokens: await issueTokens(tx, grant.grantId), grant };
}

export async function refreshTokens(
  tx: AnySql,
  client: OAuthClient,
  input: { refreshToken?: string; resourceMcpId?: string | null },
): Promise<{ tokens: TokenResponse; grant: GrantInfo } | { reuse: GrantInfo | null }> {
  if (!input.refreshToken) throw new OAuthError("invalid_request", "refresh_token fehlt.");
  const [row] = await tx<{ grant_id: string; client_id: string; used_at: Date | null; expires_at: Date }[]>`
    select t.grant_id, g.client_id, t.used_at, t.expires_at
    from oauth_tokens t join oauth_grants g on g.id = t.grant_id
    where t.token_hash = ${sha256Hex(input.refreshToken)} and t.kind = 'refresh'
    for update of t`;
  if (!row || row.client_id !== client.id) throw new OAuthError("invalid_grant", "Unbekanntes refresh_token.");
  if (row.used_at) {
    // Schon benutzt: Das Token ist vermutlich abgegriffen worden. Die ganze Verbindung wird getrennt.
    const grant = await usableGrant(tx, row.grant_id);
    await revokeGrant(tx, row.grant_id);
    return { reuse: grant };
  }
  if (row.expires_at < new Date()) throw new OAuthError("invalid_grant", "refresh_token ist abgelaufen.");
  const grant = await usableGrant(tx, row.grant_id);
  if (!grant) throw new OAuthError("invalid_grant", "Der Zugang ist gesperrt oder wurde getrennt.");
  if (input.resourceMcpId && input.resourceMcpId !== grant.mcpId) {
    throw new OAuthError("invalid_target", "Das Token gilt für einen anderen MCP.");
  }
  await tx`update oauth_tokens set used_at = now() where token_hash = ${sha256Hex(input.refreshToken)}`;
  return { tokens: await issueTokens(tx, grant.grantId), grant };
}

/** Prüft ein Zugriffs-Token für genau diesen MCP. */
export async function authenticateAccessToken(sql: AnySql, token: string, mcpId: string): Promise<GrantInfo | null> {
  const [row] = await sql<{ grant_id: string }[]>`
    select t.grant_id from oauth_tokens t join oauth_grants g on g.id = t.grant_id
    where t.token_hash = ${sha256Hex(token)} and t.kind = 'access' and t.expires_at > now() and g.mcp_id = ${mcpId}`;
  if (!row) return null;
  const grant = await usableGrant(sql, row.grant_id);
  if (grant) {
    await sql`
      update oauth_grants set last_used_at = now()
      where id = ${grant.grantId} and (last_used_at is null or last_used_at < now() - interval '1 minute')`;
  }
  return grant;
}

export async function revokeGrant(sql: AnySql, grantId: string): Promise<boolean> {
  const result = await sql`update oauth_grants set revoked_at = now() where id = ${grantId} and revoked_at is null`;
  await sql`delete from oauth_tokens where grant_id = ${grantId}`;
  await sql`delete from oauth_codes where grant_id = ${grantId}`;
  return result.count === 1;
}

/** Widerruf über den Client (RFC 7009): Das Token beendet die ganze Verbindung. */
export async function revokeByToken(sql: AnySql, client: OAuthClient, token: string): Promise<string | null> {
  const [row] = await sql<{ grant_id: string }[]>`
    select t.grant_id from oauth_tokens t join oauth_grants g on g.id = t.grant_id
    where t.token_hash = ${sha256Hex(token)} and g.client_id = ${client.id}`;
  if (!row) return null;
  return (await revokeGrant(sql, row.grant_id)) ? row.grant_id : null;
}

export interface Connection {
  id: string;
  mcpId: string;
  clientName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function listConnections(sql: AnySql, filter: { mcpId?: string; userId?: string }): Promise<Connection[]> {
  const rows = await sql<{ id: string; mcp_id: string; name: string | null; created_at: Date; last_used_at: Date | null }[]>`
    select g.id, g.mcp_id, c.name, g.created_at, g.last_used_at
    from oauth_grants g join oauth_clients c on c.id = g.client_id
    where g.revoked_at is null
      and (${filter.mcpId ?? null}::uuid is null or g.mcp_id = ${filter.mcpId ?? null}::uuid)
      and (${filter.userId ?? null}::uuid is null or g.user_id = ${filter.userId ?? null}::uuid)
    order by g.created_at desc`;
  return rows.map((row) => ({
    id: row.id,
    mcpId: row.mcp_id,
    clientName: row.name,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  }));
}

/** Aufräumen im Worker: abgelaufene Anfragen, Codes und Tokens; Clients, die nie verbunden wurden. */
export async function purgeExpiredOAuth(sql: AnySql): Promise<void> {
  await sql`delete from oauth_requests where expires_at < now()`;
  await sql`delete from oauth_codes where expires_at < now()`;
  await sql`delete from oauth_tokens where expires_at < now()`;
  await sql`
    delete from oauth_clients c
    where c.created_at < now() - interval '7 days'
      and not exists (select 1 from oauth_grants g where g.client_id = c.id)
      and not exists (select 1 from oauth_requests r where r.client_id = c.id)`;
}
