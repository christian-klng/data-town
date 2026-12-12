import type { FastifyInstance } from "fastify";
import { getIdpConfig } from "../../auth/idp.js";
import { ROLE_LABELS } from "../../auth/users.js";
import { isSetupComplete } from "../../setup/setup.js";
import { currentSession, type AppDeps } from "../context.js";

export function registerStatusRoutes(app: FastifyInstance, deps: AppDeps): void {
  /** Öffentlich: Was die Oberfläche vor dem Login wissen muss. */
  app.get("/api/status", async (_request, reply) => {
    const idp = await getIdpConfig(deps.sql, deps.vault);
    return reply.send({
      version: deps.config.APP_VERSION,
      setupComplete: await isSetupComplete(deps.sql),
      idpName: idp?.displayName ?? null,
    });
  });

  /** Der angemeldete Nutzer. */
  app.get("/api/me", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated" });
    const { user } = session;
    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        roleLabel: ROLE_LABELS[user.role],
      },
      mfa: session.mfa,
      expiresAt: session.expiresAt,
    });
  });
}
