import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel, type User } from "../../auth/users.js";
import {
  activationFor,
  approvalDenied,
  createMcp,
  getMcp,
  listMcps,
  setMcpStatus,
  TEMPLATE_LABELS,
  type Mcp,
  type McpTemplate,
} from "../../mcp/mcps.js";
import { listConnections, revokeGrant } from "../../oauth/oauth.js";
import { baseUrl, currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";
import { mcpUrl } from "./oauth.js";

/**
 * MCPs verwalten (Admins), einsehen (Prüfer) und die eigenen MCPs mit Verbindungsadresse (alle).
 */

const createSchema = z.object({
  userId: z.uuid("Bitte eine Person auswählen."),
  name: z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang."),
  template: z.enum(Object.keys(TEMPLATE_LABELS) as [McpTemplate, ...McpTemplate[]]).default("read_only"),
});

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .refine((value) => value.name !== undefined || value.status !== undefined, "Keine Änderung angegeben.");

function withUrl(request: FastifyRequest, deps: AppDeps, mcp: Mcp) {
  return { ...mcp, url: mcpUrl(baseUrl(request, deps), mcp.id), templateLabel: TEMPLATE_LABELS[mcp.template] };
}

function actorOf(user: User) {
  return { actorUserId: user.id, actorLabel: userLabel(user) };
}

export function registerMcpAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/admin/mcps", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const [mcps, connections] = await Promise.all([listMcps(deps.sql), listConnections(deps.sql, {})]);
    return reply.send({
      mcps: mcps.map((mcp) => ({
        ...withUrl(request, deps, mcp),
        connectionList: connections.filter((connection) => connection.mcpId === mcp.id),
      })),
      templates: TEMPLATE_LABELS,
    });
  });

  app.post<{ Body: unknown }>("/api/admin/mcps", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const owner = await getUser(deps.sql, parsed.data.userId);
    if (!owner || !owner.active) return reply.code(400).send({ error: "invalid", message: "Diese Person gibt es nicht oder sie ist deaktiviert." });

    const id = await deps.sql.begin(async (tx) => {
      const activation = await activationFor(tx, session.user, owner.id);
      const id = await createMcp(tx, { ...parsed.data, createdBy: session.user.id, activation });
      await appendAuditTx(tx, {
        category: "admin",
        action: "mcp.created",
        ...actorOf(session.user),
        targetType: "mcp",
        targetId: id,
        details: {
          mcp: parsed.data.name,
          user: userLabel(owner),
          template: parsed.data.template,
          status: activation.status,
          ...(activation.status === "active" && activation.withoutSecondPerson ? { withoutSecondPerson: true } : {}),
        },
      });
      return id;
    });
    const mcp = (await getMcp(deps.sql, id))!;
    return reply.send({ mcp: withUrl(request, deps, mcp) });
  });

  app.patch<{ Params: { id: string }; Body: unknown }>("/api/admin/mcps/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = patchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const mcp = z.uuid().safeParse(request.params.id).success ? await getMcp(deps.sql, request.params.id) : null;
    if (!mcp) return reply.code(404).send({ error: "not_found", message: "MCP nicht gefunden." });

    await deps.sql.begin(async (tx) => {
      if (parsed.data.name && parsed.data.name !== mcp.name) {
        await tx`update mcps set name = ${parsed.data.name} where id = ${mcp.id}`;
        await appendAuditTx(tx, {
          category: "admin",
          action: "mcp.renamed",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: { from: mcp.name, to: parsed.data.name },
        });
      }
      if (parsed.data.status === "disabled" && mcp.status !== "disabled") {
        await setMcpStatus(tx, mcp.id, { status: "disabled" });
        await appendAuditTx(tx, {
          category: "admin",
          action: "mcp.disabled",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: { mcp: mcp.name, user: mcp.userLabel },
        });
      }
      if (parsed.data.status === "active" && mcp.status === "disabled") {
        // Wieder einschalten ist eine neue Freigabe: den eigenen MCP gibt eine zweite Person frei.
        const activation = await activationFor(tx, session.user, mcp.userId);
        await setMcpStatus(tx, mcp.id, activation);
        await appendAuditTx(tx, {
          category: "admin",
          action: activation.status === "active" ? "mcp.enabled" : "mcp.enable_requested",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: {
            mcp: mcp.name,
            user: mcp.userLabel,
            ...(activation.status === "active" && activation.withoutSecondPerson ? { withoutSecondPerson: true } : {}),
          },
        });
      }
    });
    return reply.send({ mcp: withUrl(request, deps, (await getMcp(deps.sql, mcp.id))!) });
  });

  /** Freigabe eines wartenden MCP durch eine zweite Person (anderer Admin, sonst Prüfer). */
  app.post<{ Params: { id: string } }>("/api/admin/mcps/:id/approve", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    const mcp = z.uuid().safeParse(request.params.id).success ? await getMcp(deps.sql, request.params.id) : null;
    if (!mcp) return reply.code(404).send({ error: "not_found", message: "MCP nicht gefunden." });
    const denied = await approvalDenied(deps.sql, session.user, mcp);
    if (denied) return reply.code(403).send({ error: "forbidden", message: denied });
    await deps.sql.begin(async (tx) => {
      await setMcpStatus(tx, mcp.id, { status: "active", approvedBy: session.user.id, withoutSecondPerson: false });
      await appendAuditTx(tx, {
        category: "admin",
        action: "mcp.approved",
        ...actorOf(session.user),
        targetType: "mcp",
        targetId: mcp.id,
        details: { mcp: mcp.name, user: mcp.userLabel, role: session.user.role },
      });
    });
    return reply.send({ mcp: withUrl(request, deps, (await getMcp(deps.sql, mcp.id))!) });
  });

  app.delete<{ Params: { id: string } }>("/api/admin/mcps/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const mcp = z.uuid().safeParse(request.params.id).success ? await getMcp(deps.sql, request.params.id) : null;
    if (!mcp) return reply.code(404).send({ error: "not_found", message: "MCP nicht gefunden." });
    await deps.sql.begin(async (tx) => {
      await tx`delete from mcps where id = ${mcp.id}`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "mcp.deleted",
        ...actorOf(session.user),
        targetType: "mcp",
        targetId: mcp.id,
        details: { mcp: mcp.name, user: mcp.userLabel },
      });
    });
    return reply.send({ ok: true });
  });

  /** Verbindung eines KI-Clients trennen (Admin). Alle Tokens dieser Verbindung gelten sofort nicht mehr. */
  app.post<{ Params: { id: string } }>("/api/admin/connections/:id/revoke", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    return revokeConnection(request.params.id, session.user, null, deps, reply);
  });

  // ---- Eigene MCPs -------------------------------------------------------------------------------------------

  app.get("/api/my/mcps", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const [mcps, connections] = await Promise.all([
      listMcps(deps.sql, { userId: session.user.id }),
      listConnections(deps.sql, { userId: session.user.id }),
    ]);
    return reply.send({
      mcps: mcps.map((mcp) => ({
        ...withUrl(request, deps, mcp),
        connectionList: connections.filter((connection) => connection.mcpId === mcp.id),
      })),
    });
  });

  app.post<{ Params: { id: string } }>("/api/my/connections/:id/revoke", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    return revokeConnection(request.params.id, session.user, session.user.id, deps, reply);
  });
}

async function revokeConnection(
  grantId: string,
  actor: User,
  ownerId: string | null,
  deps: AppDeps,
  reply: import("fastify").FastifyReply,
) {
  if (!z.uuid().safeParse(grantId).success) return reply.code(404).send({ error: "not_found" });
  const [grant] = await deps.sql<{ mcp_id: string; user_id: string; mcp_name: string; client_name: string | null }[]>`
    select g.mcp_id, g.user_id, m.name as mcp_name, c.name as client_name
    from oauth_grants g join mcps m on m.id = g.mcp_id join oauth_clients c on c.id = g.client_id
    where g.id = ${grantId} and g.revoked_at is null`;
  if (!grant || (ownerId && grant.user_id !== ownerId)) {
    return reply.code(404).send({ error: "not_found", message: "Verbindung nicht gefunden." });
  }
  await deps.sql.begin(async (tx) => {
    await revokeGrant(tx, grantId);
    await appendAuditTx(tx, {
      category: "mcp",
      action: "mcp.disconnected",
      ...actorOf(actor),
      targetType: "mcp",
      targetId: grant.mcp_id,
      details: { mcp: grant.mcp_name, client: grant.client_name, by: ownerId ? "owner" : "admin" },
    });
  });
  return reply.send({ ok: true });
}
