import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx, listAudit, verifyAuditChain, type AuditCategory } from "../../audit/audit.js";
import { getIdpConfig, saveIdpConfig, toPublicIdpConfig } from "../../auth/idp.js";
import { clearDiscoveryCache, testIdp } from "../../auth/oidc.js";
import { deleteUserSessions } from "../../auth/sessions.js";
import { countActiveAdmins, getUser, listUsers, ROLES, userLabel } from "../../auth/users.js";
import { oidcOptions, redirectUri, requireRole, type AppDeps } from "../context.js";
import { idpInputSchema } from "./setup.js";

const userPatchSchema = z
  .object({
    role: z.enum(ROLES as [string, ...string[]]).optional(),
    active: z.boolean().optional(),
  })
  .refine((value) => value.role !== undefined || value.active !== undefined, "Keine Änderung angegeben");

export function registerAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  // ---- Nutzer -------------------------------------------------------------------------------------------

  app.get("/api/admin/users", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin"]))) return;
    return reply.send({ users: await listUsers(deps.sql) });
  });

  app.patch<{ Params: { id: string }; Body: unknown }>("/api/admin/users/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = userPatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: parsed.error.issues[0]?.message });
    if (!z.uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "not_found" });

    const target = await getUser(deps.sql, request.params.id);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Nutzer nicht gefunden." });
    if (target.id === session.user.id) {
      return reply
        .code(400)
        .send({ error: "self", message: "Die eigene Rolle und den eigenen Zugang ändert ein anderer Admin." });
    }

    const newRole = parsed.data.role ?? target.role;
    const newActive = parsed.data.active ?? target.active;
    const removesAdmin = target.role === "admin" && target.active && (newRole !== "admin" || !newActive);
    if (removesAdmin && (await countActiveAdmins(deps.sql)) <= 1) {
      return reply.code(400).send({ error: "last_admin", message: "Der letzte aktive Admin kann nicht entfernt werden." });
    }

    const updated = await deps.sql.begin(async (tx) => {
      await tx`update users set role = ${newRole}, active = ${newActive} where id = ${target.id}`;
      const actor = { actorUserId: session.user.id, actorLabel: userLabel(session.user) };
      if (newRole !== target.role) {
        await appendAuditTx(tx, {
          category: "admin",
          action: "user.role_changed",
          ...actor,
          targetType: "user",
          targetId: target.id,
          details: { user: userLabel(target), from: target.role, to: newRole },
        });
      }
      if (newActive !== target.active) {
        await appendAuditTx(tx, {
          category: "admin",
          action: newActive ? "user.activated" : "user.deactivated",
          ...actor,
          targetType: "user",
          targetId: target.id,
          details: { user: userLabel(target) },
        });
      }
      return getUser(tx, target.id);
    });
    // Rolle oder Zugang geändert: bestehende Sitzungen beenden, damit die Änderung sofort gilt.
    await deleteUserSessions(deps.sql, target.id);
    return reply.send({ user: updated });
  });

  // ---- IdP-Einstellungen -------------------------------------------------------------------------------

  app.get("/api/admin/idp", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin"]))) return;
    const idp = await getIdpConfig(deps.sql, deps.vault);
    return reply.send({ idp: idp ? toPublicIdpConfig(idp) : null, redirectUri: redirectUri(request, deps) });
  });

  app.put<{ Body: unknown }>("/api/admin/idp", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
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

    // Nur geänderte Felder ins Log, das Secret selbst nie.
    const changed: Record<string, unknown> = {};
    if (existing) {
      for (const key of ["displayName", "issuer", "clientId", "scopes", "requireAdminMfa"] as const) {
        if (existing[key] !== idp[key]) changed[key] = { from: existing[key], to: idp[key] };
      }
      if (existing.clientSecret !== idp.clientSecret) changed.clientSecret = "geändert";
    }
    await deps.sql.begin(async (tx) => {
      await saveIdpConfig(tx, deps.vault, idp);
      await appendAuditTx(tx, {
        category: "admin",
        action: "idp.updated",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "idp",
        details: changed,
      });
    });
    clearDiscoveryCache();
    return reply.send({ idp: toPublicIdpConfig(idp) });
  });

  // ---- Audit-Log -----------------------------------------------------------------------------------------

  app.get<{ Querystring: { beforeId?: string; category?: string; limit?: string } }>(
    "/api/audit",
    async (request, reply) => {
      if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
      const category = ["login", "admin", "system"].includes(request.query.category ?? "")
        ? (request.query.category as AuditCategory)
        : undefined;
      const beforeId = Number(request.query.beforeId) || undefined;
      const limit = Number(request.query.limit) || 50;
      return reply.send({ entries: await listAudit(deps.sql, { beforeId, category, limit }) });
    },
  );

  app.get("/api/audit/verify", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send(await verifyAuditChain(deps.sql));
  });
}
