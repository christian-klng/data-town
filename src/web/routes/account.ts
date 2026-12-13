import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAudit } from "../../audit/audit.js";
import {
  changePassword,
  countRecoveryCodes,
  disableTotp,
  getUserLink,
  replaceRecoveryCodes,
  setPasswordWithLink,
  verifySecondFactor,
} from "../../auth/accounts.js";
import { passwordProblem, verifyPassword } from "../../auth/passwords.js";
import { sha256Hex } from "../../crypto/tokens.js";
import { getUserRow, userLabel } from "../../auth/users.js";
import { COOKIES, currentSession, firstIssue, type AppDeps } from "../context.js";

/** „Mein Konto“ (angemeldet) und Einladungs-/Rücksetz-Links (ohne Anmeldung). */
export function registerAccountRoutes(app: FastifyInstance, deps: AppDeps): void {
  // ---- Links ------------------------------------------------------------------------------------------

  app.get<{ Params: { token: string } }>("/api/links/:token", async (request, reply) => {
    const link = await getUserLink(deps.sql, request.params.token);
    if (!link) {
      return reply
        .code(404)
        .send({ error: "link_invalid", message: "Dieser Link ist abgelaufen oder wurde schon benutzt. Bitte einen Admin um einen neuen." });
    }
    return reply.send({
      purpose: link.purpose,
      email: link.user.email,
      displayName: link.user.displayName,
      expiresAt: link.expiresAt,
    });
  });

  app.post<{ Params: { token: string }; Body: unknown }>("/api/links/:token", async (request, reply) => {
    const parsed = z.object({ password: z.string() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const problem = passwordProblem(parsed.data.password);
    if (problem) return reply.code(400).send({ error: "password", message: problem });

    const result = await setPasswordWithLink(deps.sql, request.params.token, parsed.data.password);
    if (!result) {
      return reply
        .code(404)
        .send({ error: "link_invalid", message: "Dieser Link ist abgelaufen oder wurde schon benutzt. Bitte einen Admin um einen neuen." });
    }
    await appendAudit(deps.sql, {
      category: "admin",
      action: "account.password_set",
      actorUserId: result.user.id,
      actorLabel: userLabel(result.user),
      targetType: "user",
      targetId: result.user.id,
      details: { via: result.purpose === "invite" ? "Einladung" : "Zurücksetzen" },
    });
    return reply.send({ ok: true, email: result.user.email });
  });

  // ---- Mein Konto -------------------------------------------------------------------------------------

  app.get("/api/account", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    return reply.send({
      totpEnabled: session.user.totpEnabled,
      totpRequired: session.user.role === "admin",
      recoveryCodesLeft: await countRecoveryCodes(deps.sql, session.user.id),
      phone: (await deps.sql<{ phone: string | null }[]>`select phone from users where id = ${session.user.id}`)[0]?.phone ?? null,
    });
  });

  app.post<{ Body: unknown }>("/api/account/password", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    const parsed = z.object({ current: z.string(), password: z.string() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const row = await getUserRow(deps.sql, session.user.id);
    if (!(await verifyPassword(parsed.data.current, row?.password_hash))) {
      return reply.code(400).send({ error: "current_password", message: "Das bisherige Passwort stimmt nicht." });
    }
    const problem = passwordProblem(parsed.data.password);
    if (problem) return reply.code(400).send({ error: "password", message: problem });

    await changePassword(deps.sql, session.user.id, parsed.data.password);
    // Andere Sitzungen (z.B. auf einem verlorenen Gerät) enden; die aktuelle bleibt bestehen.
    const currentTokenHash = sha256Hex(request.cookies[COOKIES.session] ?? "");
    await deps.sql`delete from sessions where user_id = ${session.user.id} and token_hash <> ${currentTokenHash}`;
    await appendAudit(deps.sql, {
      category: "admin",
      action: "account.password_changed",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "user",
      targetId: session.user.id,
    });
    return reply.send({ ok: true });
  });

  app.post<{ Body: unknown }>("/api/account/totp/disable", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    if (session.user.role === "admin") {
      return reply.code(403).send({ error: "required", message: "Für Admins ist der zweite Faktor Pflicht." });
    }
    const parsed = z.object({ code: z.string().trim().min(1, "Bitte den Code eingeben.") }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    if (!(await verifySecondFactor(deps.sql, deps.vault, session.user.id, parsed.data.code)).ok) {
      return reply.code(400).send({ error: "second_factor", message: "Der Code stimmt nicht." });
    }
    await disableTotp(deps.sql, session.user.id);
    await appendAudit(deps.sql, {
      category: "admin",
      action: "account.totp_disabled",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "user",
      targetId: session.user.id,
    });
    return reply.send({ ok: true });
  });

  app.post<{ Body: unknown }>("/api/account/recovery-codes", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    if (!session.user.totpEnabled) return reply.code(400).send({ error: "no_totp", message: "Der zweite Faktor ist nicht eingerichtet." });
    const parsed = z.object({ code: z.string().trim().min(1, "Bitte den Code eingeben.") }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    if (!(await verifySecondFactor(deps.sql, deps.vault, session.user.id, parsed.data.code)).ok) {
      return reply.code(400).send({ error: "second_factor", message: "Der Code stimmt nicht." });
    }
    const recoveryCodes = await replaceRecoveryCodes(deps.sql, session.user.id);
    await appendAudit(deps.sql, {
      category: "admin",
      action: "account.recovery_codes_renewed",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      targetType: "user",
      targetId: session.user.id,
    });
    return reply.send({ recoveryCodes });
  });

}
