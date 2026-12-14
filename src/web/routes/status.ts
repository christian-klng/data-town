import type { FastifyInstance } from "fastify";
import { ROLE_LABELS } from "../../auth/users.js";
import { availableUpdate } from "../../ops/updates.js";
import { isSetupComplete } from "../../setup/setup.js";
import { currentSession, type AppDeps } from "../context.js";

export function registerStatusRoutes(app: FastifyInstance, deps: AppDeps): void {
  /**
   * Öffentlich: Was die Oberfläche vor dem Login wissen muss. Angemeldete Admins erfahren zusätzlich, ob es eine
   * neuere Version gibt (KONZEPT.md, Abschnitt 12).
   */
  app.get("/api/status", async (request, reply) => {
    const session = await currentSession(request, deps);
    const update = session?.user.role === "admin" ? await availableUpdate(deps.sql, deps.config) : null;
    return reply.send({
      version: deps.config.APP_VERSION,
      setupComplete: await isSetupComplete(deps.sql),
      ...(update ? { update } : {}),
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
        totpEnabled: user.totpEnabled,
      },
      mfa: session.mfa,
      expiresAt: session.expiresAt,
    });
  });
}
