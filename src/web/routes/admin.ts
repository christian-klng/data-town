import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { appendAuditTx, listAudit, verifyAuditChain, type AuditCategory } from "../../audit/audit.js";
import { AccountError, createUser, createUserLink, LINK_DAYS, resetAccount } from "../../auth/accounts.js";
import { deleteUserSessions } from "../../auth/sessions.js";
import { countActiveAdmins, getUser, listUsers, ROLES, userLabel, type Role } from "../../auth/users.js";
import { baseUrl, firstIssue, requireRole, type AppDeps } from "../context.js";
import { displayNameSchema, emailSchema } from "./setup.js";

const roleSchema = z.enum(ROLES as [Role, ...Role[]], "Unbekannte Rolle.");

const userCreateSchema = z.object({
  displayName: displayNameSchema,
  email: emailSchema,
  role: roleSchema.default("mitarbeiter"),
});

const userPatchSchema = z
  .object({ role: roleSchema.optional(), active: z.boolean().optional() })
  .refine((value) => value.role !== undefined || value.active !== undefined, "Keine Änderung angegeben.");

function linkUrl(request: FastifyRequest, deps: AppDeps, token: string): string {
  return `${baseUrl(request, deps)}/einladung/${token}`;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  // ---- Nutzer -------------------------------------------------------------------------------------------

  app.get("/api/admin/users", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin"]))) return;
    const users = await listUsers(deps.sql);
    const pending = await deps.sql<{ user_id: string; purpose: string; expires_at: Date }[]>`
      select user_id, purpose, expires_at from user_links where expires_at > now()`;
    const links = new Map(pending.map((link) => [link.user_id, link]));
    return reply.send({
      users: users.map((user) => {
        const link = links.get(user.id);
        return { ...user, linkExpiresAt: link?.expires_at.toISOString() ?? null };
      }),
    });
  });

  app.post<{ Body: unknown }>("/api/admin/users", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = userCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });

    try {
      const { user, token } = await deps.sql.begin(async (tx) => {
        const user = await createUser(tx, parsed.data);
        const token = await createUserLink(tx, user.id, "invite");
        await appendAuditTx(tx, {
          category: "admin",
          action: "user.created",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "user",
          targetId: user.id,
          details: { user: userLabel(user), email: user.email, role: user.role },
        });
        return { user, token };
      });
      return reply.send({ user, link: linkUrl(request, deps, token), linkDays: LINK_DAYS });
    } catch (error) {
      if (error instanceof AccountError) return reply.code(409).send({ error: error.code, message: error.message });
      throw error;
    }
  });

  /**
   * Neuer Link: Bei offener Einladung wird sie erneuert. Hat die Person schon ein Passwort, wird das Konto
   * zurückgesetzt (Passwort und zweiter Faktor weg, alle Sitzungen beendet).
   */
  app.post<{ Params: { id: string } }>("/api/admin/users/:id/link", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    if (!z.uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "not_found" });
    const target = await getUser(deps.sql, request.params.id);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Nutzer nicht gefunden." });
    if (target.id === session.user.id) {
      return reply.code(400).send({
        error: "self",
        message: "Das eigene Konto setzt ein anderer Admin zurück. Ihr Passwort ändern Sie unter „Mein Konto“.",
      });
    }

    const isReset = target.hasPassword || target.totpEnabled;
    const token = await deps.sql.begin(async (tx) => {
      if (isReset) await resetAccount(tx, target.id);
      const token = await createUserLink(tx, target.id, isReset ? "reset" : "invite");
      await appendAuditTx(tx, {
        category: "admin",
        action: isReset ? "user.reset" : "user.invite_renewed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: target.id,
        details: { user: userLabel(target) },
      });
      return token;
    });
    return reply.send({ link: linkUrl(request, deps, token), linkDays: LINK_DAYS, reset: isReset });
  });

  app.patch<{ Params: { id: string }; Body: unknown }>("/api/admin/users/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = userPatchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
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

  // ---- Audit-Log -----------------------------------------------------------------------------------------

  app.get<{ Querystring: { beforeId?: string; category?: string; limit?: string; subject?: string; from?: string; to?: string } }>(
    "/api/audit",
    async (request, reply) => {
      if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
      const category = ["login", "admin", "system", "mcp"].includes(request.query.category ?? "")
        ? (request.query.category as AuditCategory)
        : undefined;
      const beforeId = Number(request.query.beforeId) || undefined;
      const limit = Number(request.query.limit) || 50;
      // Filter aus den Links der Aufgabenliste: MCP oder Person und Zeitraum.
      const subjectId = z.uuid().safeParse(request.query.subject).success ? request.query.subject : undefined;
      const date = (value: string | undefined) => {
        const parsed = value ? new Date(value) : null;
        return parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
      };
      return reply.send({
        entries: await listAudit(deps.sql, { beforeId, category, limit, subjectId, from: date(request.query.from), to: date(request.query.to) }),
      });
    },
  );

  app.get("/api/audit/verify", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send(await verifyAuditChain(deps.sql));
  });

}
