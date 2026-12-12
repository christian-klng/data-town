import type { FastifyInstance } from "fastify";
import { appendAudit } from "../../audit/audit.js";
import { getIdpConfig } from "../../auth/idp.js";
import { handleIdentity } from "../../auth/login.js";
import { finishLogin, LoginError, startLogin, type LoginPurpose } from "../../auth/oidc.js";
import { createSession, deleteSession, getSession } from "../../auth/sessions.js";
import { userLabel } from "../../auth/users.js";
import { hasSetupSession, isSetupComplete } from "../../setup/setup.js";
import { baseUrl, COOKIES, cookieOptions, oidcOptions, redirectUri, type AppDeps } from "../context.js";

/** Anmeldung über den IdP: /auth/login leitet weiter, /auth/callback nimmt die Antwort entgegen. */
export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get<{ Querystring: { purpose?: string } }>("/auth/login", async (request, reply) => {
    const purpose: LoginPurpose = request.query.purpose === "setup" ? "setup" : "login";
    const target = purpose === "setup" ? "/setup" : "/login";

    if (purpose === "setup" && !(await hasSetupSession(deps.sql, request.cookies[COOKIES.setup]))) {
      return reply.redirect(`${target}?error=setup_session`);
    }
    if (purpose === "login" && !(await isSetupComplete(deps.sql))) {
      return reply.redirect("/setup");
    }
    const idp = await getIdpConfig(deps.sql, deps.vault);
    if (!idp) return reply.redirect(`${target}?error=idp_missing`);

    try {
      const { requestId, authorizationUrl } = await startLogin(
        deps.sql,
        idp,
        { purpose, redirectUri: redirectUri(request, deps) },
        oidcOptions(deps),
      );
      reply.setCookie(COOKIES.login, requestId, cookieOptions(request, deps, 600));
      return reply.redirect(authorizationUrl);
    } catch (error) {
      request.log.error({ err: error }, "IdP nicht erreichbar");
      return reply.redirect(`${target}?error=idp_unreachable`);
    }
  });

  app.get("/auth/callback", async (request, reply) => {
    const idp = await getIdpConfig(deps.sql, deps.vault);
    const requestId = request.cookies[COOKIES.login];
    reply.clearCookie(COOKIES.login, { path: "/" });
    if (!idp) return reply.redirect("/login?error=idp_missing");

    const callbackUrl = new URL(request.url, baseUrl(request, deps));
    let result: Awaited<ReturnType<typeof finishLogin>>;
    try {
      result = await finishLogin(deps.sql, idp, { requestId, callbackUrl }, oidcOptions(deps));
    } catch (error) {
      const code = error instanceof LoginError ? error.code : "idp_error";
      request.log.warn({ err: error }, "Anmeldung beim IdP fehlgeschlagen");
      await appendAudit(deps.sql, {
        category: "login",
        action: "login.failed",
        actorLabel: "unbekannt",
        details: { reason: code },
      });
      return reply.redirect(`/login?error=${code}`);
    }

    const outcome = await handleIdentity(deps.sql, idp, result.purpose, result.identity);
    const target = result.purpose === "setup" ? "/setup" : "/login";
    if (!outcome.ok) return reply.redirect(`${target}?error=${outcome.code}`);

    const token = await createSession(deps.sql, {
      userId: outcome.user.id,
      mfa: outcome.mfa,
      hours: deps.config.SESSION_HOURS,
    });
    reply.clearCookie(COOKIES.setup, { path: "/" });
    reply.setCookie(COOKIES.session, token, cookieOptions(request, deps, deps.config.SESSION_HOURS * 3600));
    return reply.redirect("/");
  });

  app.post("/auth/logout", async (request, reply) => {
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
