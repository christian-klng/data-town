import * as client from "openid-client";
import type { Sql } from "../db/client.js";
import { randomToken } from "../crypto/tokens.js";
import type { IdpConfig } from "./idp.js";

/**
 * Anmeldung beim IdP des Kunden per OpenID Connect (Authorization Code Flow mit PKCE, state und nonce).
 * Getestet mit Authentik; Microsoft Entra ID, Google, Keycloak usw. funktionieren über denselben Standard.
 */

export type LoginPurpose = "login" | "setup";

export interface OidcOptions {
  /** Nur für die lokale Entwicklung: IdP über http erlauben. */
  allowInsecure: boolean;
}

export interface IdentityClaims {
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  amr: unknown;
}

/** Discovery-Ergebnisse kurz zwischenspeichern, damit nicht jeder Login das IdP-Dokument neu lädt. */
const discoveryCache = new Map<string, { config: client.Configuration; expires: number }>();
const DISCOVERY_TTL_MS = 10 * 60 * 1000;

export function clearDiscoveryCache(): void {
  discoveryCache.clear();
}

export async function discover(idp: IdpConfig, options: OidcOptions): Promise<client.Configuration> {
  const cacheKey = `${idp.issuer}|${idp.clientId}|${idp.clientSecret}`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.config;

  const issuerUrl = new URL(idp.issuer);
  if (issuerUrl.protocol !== "https:" && !options.allowInsecure) {
    throw new Error("Die Adresse des IdP muss mit https:// beginnen.");
  }
  const config = await client.discovery(
    issuerUrl,
    idp.clientId,
    idp.clientSecret,
    undefined,
    options.allowInsecure ? { execute: [client.allowInsecureRequests] } : undefined,
  );
  discoveryCache.set(cacheKey, { config, expires: Date.now() + DISCOVERY_TTL_MS });
  return config;
}

/** Prüft, ob der IdP erreichbar ist und ein gültiges OIDC-Discovery-Dokument liefert. */
export async function testIdp(idp: IdpConfig, options: OidcOptions): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    clearDiscoveryCache();
    await discover(idp, options);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Startet eine Anmeldung: merkt sich state, nonce und PKCE und liefert die Adresse beim IdP. */
export async function startLogin(
  sql: Sql,
  idp: IdpConfig,
  input: { purpose: LoginPurpose; redirectUri: string },
  options: OidcOptions,
): Promise<{ requestId: string; authorizationUrl: string }> {
  const config = await discover(idp, options);
  const codeVerifier = client.randomPKCECodeVerifier();
  const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
  const state = client.randomState();
  const nonce = client.randomNonce();
  const requestId = randomToken(24);

  await sql`delete from oidc_login_requests where created_at < now() - interval '10 minutes'`;
  await sql`
    insert into oidc_login_requests (id, state, nonce, code_verifier, purpose)
    values (${requestId}, ${state}, ${nonce}, ${codeVerifier}, ${input.purpose})`;

  const authorizationUrl = client.buildAuthorizationUrl(config, {
    redirect_uri: input.redirectUri,
    scope: idp.scopes,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
    nonce,
  });
  return { requestId, authorizationUrl: authorizationUrl.href };
}

export class LoginError extends Error {
  constructor(
    readonly code: "state_invalid" | "idp_error",
    message: string,
  ) {
    super(message);
  }
}

/** Schließt die Anmeldung ab: prüft die Antwort des IdP und liefert die Identität. */
export async function finishLogin(
  sql: Sql,
  idp: IdpConfig,
  input: { requestId: string | undefined; callbackUrl: URL },
  options: OidcOptions,
): Promise<{ purpose: LoginPurpose; identity: IdentityClaims }> {
  if (!input.requestId) throw new LoginError("state_invalid", "Keine laufende Anmeldung gefunden.");
  const [request] = await sql<{ state: string; nonce: string; code_verifier: string; purpose: LoginPurpose }[]>`
    delete from oidc_login_requests
    where id = ${input.requestId} and created_at > now() - interval '10 minutes'
    returning state, nonce, code_verifier, purpose`;
  if (!request) throw new LoginError("state_invalid", "Die Anmeldung ist abgelaufen oder unbekannt.");

  const config = await discover(idp, options);
  let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
  try {
    tokens = await client.authorizationCodeGrant(config, input.callbackUrl, {
      pkceCodeVerifier: request.code_verifier,
      expectedState: request.state,
      expectedNonce: request.nonce,
      idTokenExpected: true,
    });
  } catch (error) {
    throw new LoginError("idp_error", error instanceof Error ? error.message : String(error));
  }

  const claims = tokens.claims();
  if (!claims) throw new LoginError("idp_error", "Der IdP hat kein ID-Token geliefert.");

  let email = typeof claims.email === "string" ? claims.email : null;
  let name = typeof claims.name === "string" ? claims.name : null;
  // Manche IdPs liefern E-Mail und Name nur über den Userinfo-Endpunkt.
  if ((!email || !name) && config.serverMetadata().userinfo_endpoint) {
    try {
      const info = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
      email ??= typeof info.email === "string" ? info.email : null;
      name ??= typeof info.name === "string" ? info.name : null;
    } catch {
      // Ohne Userinfo geht es auch, dann eben ohne Namen.
    }
  }

  return {
    purpose: request.purpose,
    identity: { issuer: claims.iss, subject: claims.sub, email, name, amr: claims.amr },
  };
}
