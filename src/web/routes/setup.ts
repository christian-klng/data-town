import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAudit } from "../../audit/audit.js";
import { getIdpConfig, saveIdpConfig, toPublicIdpConfig } from "../../auth/idp.js";
import { testIdp } from "../../auth/oidc.js";
import { hasSetupSession, isSetupComplete, verifySetupCode } from "../../setup/setup.js";
import { COOKIES, cookieOptions, oidcOptions, redirectUri, type AppDeps } from "../context.js";

export const idpInputSchema = z.object({
  displayName: z.string().trim().min(1, "Bitte einen Namen angeben").max(80),
  issuer: z.url("Bitte eine gültige Adresse angeben").trim(),
  clientId: z.string().trim().min(1, "Bitte die Client-ID angeben"),
  /** Leer lassen = bisheriges Secret behalten (nur beim Ändern). */
  clientSecret: z.string().default(""),
  scopes: z.string().trim().default("openid email profile"),
  requireAdminMfa: z.boolean().default(true),
});

/** Ersteinrichtung: Code prüfen, IdP eintragen. Danach meldet sich der erste Admin über /auth/login?purpose=setup an. */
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
    const idp = await getIdpConfig(deps.sql, deps.vault);
    return reply.send({
      redirectUri: redirectUri(request, deps),
      idp: idp ? toPublicIdpConfig(idp) : null,
    });
  });

  app.post<{ Body: unknown }>("/api/setup/idp", async (request, reply) => {
    if (await isSetupComplete(deps.sql)) return reply.code(409).send({ error: "setup_done" });
    if (!(await hasSetupSession(deps.sql, request.cookies[COOKIES.setup]))) {
      return reply.code(401).send({ error: "setup_session", message: "Bitte zuerst den Einrichtungscode eingeben." });
    }
    const parsed = idpInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid", message: parsed.error.issues.map((i) => i.message).join(", ") });
    }
    const existing = await getIdpConfig(deps.sql, deps.vault);
    const clientSecret = parsed.data.clientSecret || existing?.clientSecret || "";
    if (!clientSecret) return reply.code(400).send({ error: "invalid", message: "Bitte das Client-Secret angeben." });

    const idp = { ...parsed.data, clientSecret };
    const test = await testIdp(idp, oidcOptions(deps));
    if (!test.ok) {
      return reply.code(400).send({ error: "idp_unreachable", message: `IdP nicht erreichbar: ${test.error}` });
    }
    await saveIdpConfig(deps.sql, deps.vault, idp);
    await appendAudit(deps.sql, {
      category: "admin",
      action: "setup.idp_configured",
      actorLabel: "Einrichtung",
      targetType: "idp",
      details: { issuer: idp.issuer, clientId: idp.clientId, requireAdminMfa: idp.requireAdminMfa },
    });
    return reply.send({ ok: true, idp: toPublicIdpConfig(idp) });
  });
}
