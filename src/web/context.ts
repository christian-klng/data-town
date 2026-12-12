import type { FastifyReply, FastifyRequest } from "fastify";
import { getIdpConfig } from "../auth/idp.js";
import type { OidcOptions } from "../auth/oidc.js";
import { getSession, type Session } from "../auth/sessions.js";
import type { Role } from "../auth/users.js";
import type { Config } from "../config.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";

export interface AppDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS" | "PUBLIC_URL" | "SESSION_HOURS" | "ALLOW_INSECURE_IDP">;
  logger: Logger;
  vault: Vault;
}

export const COOKIES = {
  session: "dt_session",
  setup: "dt_setup",
  login: "dt_login",
} as const;

/** Öffentliche Adresse der Instanz: aus PUBLIC_URL oder aus der Anfrage (hinter Coolify über X-Forwarded-*). */
export function baseUrl(request: FastifyRequest, deps: AppDeps): string {
  return deps.config.PUBLIC_URL ?? `${request.protocol}://${request.host}`;
}

export function redirectUri(request: FastifyRequest, deps: AppDeps): string {
  return `${baseUrl(request, deps)}/auth/callback`;
}

export function oidcOptions(deps: AppDeps): OidcOptions {
  return { allowInsecure: deps.config.ALLOW_INSECURE_IDP };
}

export function cookieOptions(request: FastifyRequest, deps: AppDeps, maxAgeSeconds?: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: baseUrl(request, deps).startsWith("https://"),
    ...(maxAgeSeconds === undefined ? {} : { maxAge: maxAgeSeconds }),
  };
}

export async function currentSession(request: FastifyRequest, deps: AppDeps): Promise<Session | null> {
  return getSession(deps.sql, request.cookies[COOKIES.session]);
}

/**
 * Lässt nur angemeldete Nutzer mit einer der Rollen durch. Admins brauchen zusätzlich eine Sitzung mit
 * zweitem Faktor, solange das in den IdP-Einstellungen verlangt wird. Sendet sonst 401/403 und liefert null.
 */
export async function requireRole(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  roles: readonly Role[],
): Promise<Session | null> {
  const session = await currentSession(request, deps);
  if (!session) {
    await reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    return null;
  }
  if (!roles.includes(session.user.role)) {
    await reply.code(403).send({ error: "forbidden", message: "Dafür fehlt die Berechtigung." });
    return null;
  }
  if (session.user.role === "admin" && !session.mfa) {
    const idp = await getIdpConfig(deps.sql, deps.vault);
    if (idp?.requireAdminMfa) {
      await reply.code(403).send({
        error: "mfa_required",
        message: "Admins brauchen eine Anmeldung mit zweitem Faktor. Bitte ab- und neu anmelden.",
      });
      return null;
    }
  }
  return session;
}
