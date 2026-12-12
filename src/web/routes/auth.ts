import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import { appendAudit } from "../../audit/audit.js";
import {
  checkPasswordLogin,
  confirmTotpSetup,
  createChallenge,
  deleteChallenge,
  getChallenge,
  registerFailedLogin,
  startTotpSetup,
  verifySecondFactor,
  type Challenge,
} from "../../auth/accounts.js";
import { deleteSession, getSession } from "../../auth/sessions.js";
import { getUser, userLabel, type User } from "../../auth/users.js";
import { completeSetup, isSetupComplete } from "../../setup/setup.js";
import { COOKIES, cookieOptions, currentSession, firstIssue, startSession, type AppDeps } from "../context.js";

const loginSchema = z.object({
  email: z.string().trim().min(1, "Bitte die E-Mail-Adresse angeben.").max(320),
  password: z.string().min(1, "Bitte das Passwort angeben.").max(1000),
});
const codeSchema = z.object({ code: z.string().trim().min(1, "Bitte den Code eingeben.").max(64) });

/** Was die Oberfläche nach dem Passwort als Nächstes zeigt. */
type NextStep = "done" | "totp" | "totp_setup";

/**
 * Anmeldung mit eigenen Konten:
 * 1. POST /api/auth/login – E-Mail und Passwort.
 * 2. Mit eingerichtetem zweitem Faktor: POST /api/auth/second-factor – Code aus der App oder Wiederherstellungscode.
 *    Admins ohne zweiten Faktor richten ihn zuerst ein: /api/auth/totp-setup/start und …/confirm.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post<{ Body: unknown }>("/api/auth/login", async (request, reply) => {
    if (!(await isSetupComplete(deps.sql))) {
      return reply.code(409).send({ error: "setup_open", message: "Die Einrichtung ist noch nicht abgeschlossen." });
    }
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });

    const result = await checkPasswordLogin(deps.sql, parsed.data.email, parsed.data.password);
    if (!result.ok) {
      await appendAudit(deps.sql, {
        category: "login",
        action: "login.failed",
        actorUserId: result.user?.id ?? null,
        actorLabel: result.user ? userLabel(result.user) : "unbekannt",
        details: { reason: result.reason, ...(result.user ? {} : { email: parsed.data.email.slice(0, 200) }) },
      });
      const message = {
        invalid: "E-Mail-Adresse oder Passwort falsch.",
        locked: "Zu viele Fehlversuche. Das Konto ist für 15 Minuten gesperrt.",
        inactive: "Dieser Zugang ist deaktiviert. Bitte wenden Sie sich an einen Admin.",
      }[result.reason];
      return reply.code(result.reason === "locked" ? 429 : 401).send({ error: result.reason, message });
    }

    const { user } = result;
    let next: NextStep = "done";
    if (user.totpEnabled) next = "totp";
    else if (user.role === "admin") next = "totp_setup";

    if (next === "done") {
      await startSession(request, reply, deps, user, false);
    } else {
      const token = await createChallenge(deps.sql, { userId: user.id, purpose: next });
      reply.setCookie(COOKIES.challenge, token, cookieOptions(request, deps, 600));
    }
    return reply.send({ next });
  });

  app.post<{ Body: unknown }>("/api/auth/second-factor", async (request, reply) => {
    const challenge = await getChallenge(deps.sql, request.cookies[COOKIES.challenge]);
    if (!challenge || challenge.purpose !== "totp") return challengeExpired(reply);
    const parsed = codeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });

    const user = (await getUser(deps.sql, challenge.userId))!;
    const check = await verifySecondFactor(deps.sql, deps.vault, user.id, parsed.data.code);
    if (!check.ok) {
      const locked = await registerFailedLogin(deps.sql, user.id);
      await appendAudit(deps.sql, {
        category: "login",
        action: "login.failed",
        actorUserId: user.id,
        actorLabel: userLabel(user),
        details: { reason: locked ? "locked" : "second_factor" },
      });
      if (locked) {
        await deleteChallenge(deps.sql, request.cookies[COOKIES.challenge]);
        return reply
          .code(429)
          .send({ error: "locked", message: "Zu viele Fehlversuche. Das Konto ist für 15 Minuten gesperrt." });
      }
      return reply.code(401).send({ error: "second_factor", message: "Der Code stimmt nicht." });
    }
    await deleteChallenge(deps.sql, request.cookies[COOKIES.challenge]);
    await startSession(request, reply, deps, user, true, check.method === "recovery" ? { recoveryCode: true } : {});
    return reply.send({ next: "done" });
  });

  // Einrichtung des zweiten Faktors: im Login-Zwischenschritt (Admins) oder angemeldet unter „Mein Konto“.
  app.post("/api/auth/totp-setup/start", async (request, reply) => {
    const subject = await totpSetupSubject(request, deps);
    if (!subject) return challengeExpired(reply);
    const { secret, uri } = await startTotpSetup(deps.sql, deps.vault, subject.user.id);
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    return reply.send({ secret, uri, qr });
  });

  app.post<{ Body: unknown }>("/api/auth/totp-setup/confirm", async (request, reply) => {
    const subject = await totpSetupSubject(request, deps);
    if (!subject) return challengeExpired(reply);
    const parsed = codeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });

    const recoveryCodes = await confirmTotpSetup(deps.sql, deps.vault, subject.user.id, parsed.data.code);
    if (!recoveryCodes) {
      return reply
        .code(400)
        .send({ error: "second_factor", message: "Der Code stimmt nicht. Bitte den aktuellen Code aus der App eingeben." });
    }
    await appendAudit(deps.sql, {
      category: "admin",
      action: "account.totp_enabled",
      actorUserId: subject.user.id,
      actorLabel: userLabel(subject.user),
      targetType: "user",
      targetId: subject.user.id,
    });

    if (subject.challenge) {
      await deleteChallenge(deps.sql, request.cookies[COOKIES.challenge]);
      if (subject.challenge.setup) {
        await completeSetup(deps.sql);
        await appendAudit(deps.sql, {
          category: "admin",
          action: "setup.completed",
          actorUserId: subject.user.id,
          actorLabel: userLabel(subject.user),
          targetType: "user",
          targetId: subject.user.id,
        });
      }
      await startSession(request, reply, deps, subject.user, true);
    }
    return reply.send({ recoveryCodes });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const token = request.cookies[COOKIES.session];
    const session = await getSession(deps.sql, token);
    await deleteSession(deps.sql, token);
    reply.clearCookie(COOKIES.session, { path: "/" });
    if (session) {
      await appendAudit(deps.sql, {
        category: "login",
        action: "logout",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
      });
    }
    return reply.send({ ok: true });
  });
}

function challengeExpired(reply: FastifyReply) {
  return reply
    .code(401)
    .send({ error: "challenge_expired", message: "Die Anmeldung ist abgelaufen. Bitte erneut mit Passwort anmelden." });
}

/** Wer gerade den zweiten Faktor einrichtet: über den Login-Zwischenschritt oder eine bestehende Sitzung. */
async function totpSetupSubject(
  request: FastifyRequest,
  deps: AppDeps,
): Promise<{ user: User; challenge: Challenge | null } | null> {
  const challenge = await getChallenge(deps.sql, request.cookies[COOKIES.challenge]);
  if (challenge?.purpose === "totp_setup") {
    const user = await getUser(deps.sql, challenge.userId);
    return user ? { user, challenge } : null;
  }
  const session = await currentSession(request, deps);
  if (session && !session.user.totpEnabled) return { user: session.user, challenge: null };
  return null;
}
