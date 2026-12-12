import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAudit } from "../../audit/audit.js";
import { createChallenge } from "../../auth/accounts.js";
import { hashPassword, passwordProblem } from "../../auth/passwords.js";
import { getUserRowByEmail, type UserRow } from "../../auth/users.js";
import { hasSetupSession, isSetupComplete, verifySetupCode } from "../../setup/setup.js";
import { COOKIES, cookieOptions, firstIssue, type AppDeps } from "../context.js";

export const emailSchema = z.email("Bitte eine gültige E-Mail-Adresse angeben.").trim().max(320);
export const displayNameSchema = z.string().trim().min(1, "Bitte einen Namen angeben.").max(120);

const adminSchema = z.object({
  displayName: displayNameSchema,
  email: emailSchema,
  password: z.string(),
});

/**
 * Ersteinrichtung:
 * 1. POST /api/setup/code – Einrichtungscode aus dem Log,
 * 2. POST /api/setup/admin – ersten Admin mit Passwort anlegen,
 * 3. zweiten Faktor einrichten (/api/auth/totp-setup/…). Danach ist die Einrichtung abgeschlossen.
 */
export function registerSetupRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post<{ Body: unknown }>("/api/setup/code", async (request, reply) => {
    if (await isSetupComplete(deps.sql)) {
      return reply.code(409).send({ error: "setup_done", message: "Die Einrichtung ist bereits abgeschlossen." });
    }
    const body = z.object({ code: z.string().min(1) }).safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid", message: "Bitte den Code eingeben." });

    const result = await verifySetupCode(deps.sql, body.data.code);
    if (!result.ok) {
      await appendAudit(deps.sql, {
        category: "login",
        action: "setup.code_failed",
        actorLabel: "Einrichtung",
        details: { reason: result.reason },
      });
      const message =
        result.reason === "locked"
          ? "Zu viele Fehlversuche. Bitte 15 Minuten warten."
          : "Der Code stimmt nicht. Er steht im Log der Instanz (Dienst „web“).";
      return reply.code(result.reason === "locked" ? 429 : 400).send({ error: result.reason, message });
    }
    await appendAudit(deps.sql, { category: "login", action: "setup.code_verified", actorLabel: "Einrichtung" });
    reply.setCookie(COOKIES.setup, result.token, cookieOptions(request, deps, 30 * 60));
    return reply.send({ ok: true });
  });

  app.get("/api/setup/state", async (request, reply) => {
    if (await isSetupComplete(deps.sql)) return reply.code(409).send({ error: "setup_done" });
    if (!(await hasSetupSession(deps.sql, request.cookies[COOKIES.setup]))) {
      return reply.code(401).send({ error: "setup_session", message: "Bitte zuerst den Einrichtungscode eingeben." });
    }
    return reply.send({ ok: true });
  });

  app.post<{ Body: unknown }>("/api/setup/admin", async (request, reply) => {
    if (await isSetupComplete(deps.sql)) return reply.code(409).send({ error: "setup_done" });
    if (!(await hasSetupSession(deps.sql, request.cookies[COOKIES.setup]))) {
      return reply.code(401).send({ error: "setup_session", message: "Die Einrichtungssitzung ist abgelaufen. Bitte den Code erneut eingeben." });
    }
    const parsed = adminSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const problem = passwordProblem(parsed.data.password);
    if (problem) return reply.code(400).send({ error: "password", message: problem });

    const { displayName, email } = parsed.data;
    const hash = await hashPassword(parsed.data.password);
    // Gibt es die Adresse schon (z.B. aus einem abgebrochenen Versuch), wird dieses Konto der erste Admin.
    const existing = await getUserRowByEmail(deps.sql, email);
    const [user] = existing
      ? await deps.sql<UserRow[]>`
          update users set display_name = ${displayName}, role = 'admin', active = true, password_hash = ${hash},
            password_changed_at = now(), totp_secret_enc = null, totp_pending_enc = null, totp_enabled_at = null,
            totp_last_step = null, failed_logins = 0, locked_until = null
          where id = ${existing.id} returning *`
      : await deps.sql<UserRow[]>`
          insert into users (email, display_name, role, password_hash, password_changed_at)
          values (${email}, ${displayName}, 'admin', ${hash}, now()) returning *`;

    await appendAudit(deps.sql, {
      category: "admin",
      action: "setup.admin_created",
      actorLabel: "Einrichtung",
      targetType: "user",
      targetId: user!.id,
      details: { user: displayName, email },
    });
    const token = await createChallenge(deps.sql, { userId: user!.id, purpose: "totp_setup", setup: true });
    reply.setCookie(COOKIES.challenge, token, cookieOptions(request, deps, 600));
    return reply.send({ next: "totp_setup" });
  });
}
