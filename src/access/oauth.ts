import { createHash, randomBytes } from "node:crypto";
import { AccessError, levelAllows, type ActionLevel, type OAuthProvider } from "../connectors/types.js";

/**
 * OAuth für Quellen (KONZEPT.md, Abschnitt 5, „Zugangs-Modul“): Anmeldung mit Code (und PKCE, wo der Anbieter es kann),
 * Erneuern mit dem Refresh-Token. Ohne externen Helfer. Gespeichert wird alles im Tresor der Quelle.
 */

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken?: string;
  /** Ablauf des Access-Tokens (ISO). Fehlt er, läuft das Token nicht von selbst ab. */
  expiresAt?: string;
  /** Bei der Anmeldung verlangte Scopes. Fehlen sie (Anmeldung vor 0.8.3), gelten die Scopes zum Lesen. */
  scopes?: string[];
}

/** Scopes für eine Anmeldung auf dieser Stufe der Quelle. */
export function scopesFor(provider: OAuthProvider, level: ActionLevel): string[] {
  const write = provider.writeScopes;
  return write && levelAllows(level, write.level) ? [...provider.scopes, ...write.scopes] : provider.scopes;
}

/** So lange vor Ablauf wird erneuert. */
const RENEW_BEFORE_MS = 2 * 60 * 1000;
const TIMEOUT_MS = 15_000;

export const RECONNECT_HINT = "Bitte im Quellen-Popup „Neu verbinden“.";

export function needsRefresh(credentials: OAuthCredentials, now = Date.now()): boolean {
  return credentials.expiresAt !== undefined && Date.parse(credentials.expiresAt) - RENEW_BEFORE_MS <= now;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizeUrl(
  provider: OAuthProvider,
  config: Record<string, unknown>,
  input: { clientId: string; redirectUri: string; state: string; scopes: string[]; codeChallenge?: string },
): string {
  const url = new URL(provider.authorizeUrl(config));
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  if (input.scopes.length) url.searchParams.set("scope", input.scopes.join(" "));
  if (input.codeChallenge) {
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  for (const [key, value] of Object.entries(provider.authorizeParams ?? {})) url.searchParams.set(key, value);
  return url.toString();
}

async function tokenRequest(
  fetcher: typeof fetch,
  provider: OAuthProvider,
  config: Record<string, unknown>,
  client: { clientId: string; clientSecret: string },
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  const body: Record<string, string> = { ...params };
  const headers: Record<string, string> = { accept: "application/json" };
  if (provider.clientAuth === "basic") {
    headers.authorization = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`;
  } else {
    body.client_id = client.clientId;
    body.client_secret = client.clientSecret;
  }
  const json = provider.tokenFormat === "json";
  headers["content-type"] = json ? "application/json" : "application/x-www-form-urlencoded";
  let response: Response;
  try {
    response = await fetcher(provider.tokenUrl(config), {
      method: "POST",
      headers,
      body: json ? JSON.stringify(body) : new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Der Anbieter ist nicht erreichbar (${error instanceof Error ? error.message : String(error)}).`);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string") {
    const code = typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
    const description = typeof data.error_description === "string" ? `: ${data.error_description}` : "";
    // Abgelehnte Anmeldung oder abgelaufenes/widerrufenes Refresh-Token: Das ist ein Zugangsfehler (🔴).
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new AccessError(`Der Anbieter lehnt die Anmeldung ab (${code}${description}).`);
    }
    throw new Error(`Der Anbieter antwortet mit einem Fehler (${code}${description}).`);
  }
  return data;
}

function fromToken(client: { clientId: string; clientSecret: string }, data: Record<string, unknown>, previousRefresh?: string): OAuthCredentials {
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : Number(data.expires_in);
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : previousRefresh;
  return {
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    accessToken: data.access_token as string,
    ...(refreshToken ? { refreshToken } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() } : {}),
  };
}

/** Code aus der Rückleitung gegen Tokens tauschen. */
export async function exchangeCode(
  fetcher: typeof fetch,
  provider: OAuthProvider,
  config: Record<string, unknown>,
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier?: string },
): Promise<{ credentials: OAuthCredentials; token: Record<string, unknown> }> {
  const data = await tokenRequest(fetcher, provider, config, input, {
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
  });
  return { credentials: fromToken(input, data), token: data };
}

/** Access-Token erneuern. Ohne Refresh-Token ist die Anmeldung abgelaufen: Zugangsfehler. */
export async function refreshCredentials(
  fetcher: typeof fetch,
  provider: OAuthProvider,
  config: Record<string, unknown>,
  credentials: OAuthCredentials,
): Promise<OAuthCredentials> {
  if (!credentials.refreshToken) throw new AccessError(`Die Anmeldung beim Anbieter ist abgelaufen. ${RECONNECT_HINT}`);
  try {
    // Nie mehr verlangen als bei der Anmeldung, sonst lehnt der Anbieter die Erneuerung ab.
    const scopes = credentials.scopes ?? provider.scopes;
    const data = await tokenRequest(fetcher, provider, config, credentials, {
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    });
    return { ...fromToken(credentials, data, credentials.refreshToken), ...(credentials.scopes ? { scopes: credentials.scopes } : {}) };
  } catch (error) {
    if (error instanceof AccessError) throw new AccessError(`${error.message} ${RECONNECT_HINT}`);
    throw error;
  }
}
