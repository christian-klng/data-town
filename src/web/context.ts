import type { FastifyReply, FastifyRequest } from "fastify";
import { appendAudit } from "../audit/audit.js";
import { registerSuccessfulLogin } from "../auth/accounts.js";
import { createSession, getSession, type Session } from "../auth/sessions.js";
import { userLabel, type Role, type User } from "../auth/users.js";
import type { Config } from "../config.js";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import type { MetadataFetcher } from "../oauth/cimd.js";
import type { ProbeOptions } from "../sources/probe.js";

export interface AppDeps {
  sql: Sql;
  config: Pick<Config, "APP_VERSION" | "WORKER_HEARTBEAT_SECONDS" | "PUBLIC_URL" | "SESSION_HOURS"> &
    Partial<Pick<Config, "UPDATE_CHECK" | "DATA_TOWN_MANAGED" | "BACKUP_DIR">>;
  logger: Logger;
  vault: Vault;
  /** Für Tests austauschbar (z.B. eine nachgebaute GitHub-API). */
  fetch?: typeof fetch;
  /** Abruf der Client-Dokumente (CIMD). Für Tests austauschbar, sonst mit Schutz gegen SSRF übers Netz. */
  clientMetadataFetch?: MetadataFetcher;
  /** „Anbindung prüfen“: für Tests andere Ports, Adressen und Zeitlimits. */
  probe?: Partial<ProbeOptions>;
}

export const COOKIES = {
  session: "dt_session",
  setup: "dt_setup",
  /** Zwischenschritt nach richtigem Passwort, bis der zweite Faktor eingegeben oder eingerichtet ist. */
  challenge: "dt_challenge",
} as const;

/** Öffentliche Adresse der Instanz: aus PUBLIC_URL oder aus der Anfrage (hinter Coolify über X-Forwarded-*). */
export function baseUrl(request: FastifyRequest, deps: AppDeps): string {
  return deps.config.PUBLIC_URL ?? `${request.protocol}://${request.host}`;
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

/** Meldet einen Nutzer an: Sitzung anlegen, Cookie setzen, Fehlversuche zurücksetzen, protokollieren. */
export async function startSession(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  user: User,
  mfa: boolean,
  details: Record<string, unknown> = {},
): Promise<void> {
  const token = await createSession(deps.sql, { userId: user.id, mfa, hours: deps.config.SESSION_HOURS });
  await registerSuccessfulLogin(deps.sql, user.id);
  await appendAudit(deps.sql, {
    category: "login",
    action: "login.success",
    actorUserId: user.id,
    actorLabel: userLabel(user),
    details: { role: user.role, mfa, ...details },
  });
  reply.clearCookie(COOKIES.challenge, { path: "/" });
  reply.setCookie(COOKIES.session, token, cookieOptions(request, deps, deps.config.SESSION_HOURS * 3600));
}

/**
 * Lässt nur angemeldete Nutzer mit einer der Rollen durch. Admins brauchen zusätzlich eine Sitzung mit
 * zweitem Faktor. Sendet sonst 401/403 und liefert null.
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
    await reply.code(403).send({
      error: "mfa_required",
      message: "Admins brauchen eine Anmeldung mit zweitem Faktor. Bitte ab- und neu anmelden.",
    });
    return null;
  }
  return session;
}

/** Fehlermeldung aus einer zod-Prüfung. */
export function firstIssue(error: { issues: { message: string }[] }): string {
  return error.issues[0]?.message ?? "Ungültige Eingabe.";
}
