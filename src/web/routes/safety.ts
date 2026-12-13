import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import { activeStops, endStop, getStop, startStop, StopConflict, stopHistory } from "../../safety/emergency.js";
import { getRuleSettings, isValidTimezone, saveRuleSettings } from "../../safety/rules.js";
import { getSource } from "../../sources/sources.js";
import { firstIssue, requireRole, type AppDeps } from "../context.js";
import { workingHoursSchema } from "./mcps.js";

/**
 * Not-Aus (KONZEPT.md, Abschnitt 11) und Sperrregeln (Abschnitt 9).
 * Auslösen, Aufheben und Regeln ändern: Admins. Lesen: Admins und Prüfer.
 */

const startSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("global"),
    reason: z.string().trim().max(500).optional(),
    revokeConnections: z.boolean().default(false),
  }),
  z.object({
    scope: z.literal("source"),
    sourceId: z.uuid("Bitte eine Quelle angeben."),
    reason: z.string().trim().max(500).optional(),
  }),
  z.object({
    scope: z.literal("user"),
    userId: z.uuid("Bitte eine Person angeben."),
    reason: z.string().trim().max(500).optional(),
    revokeConnections: z.boolean().default(false),
  }),
], "Unbekannter Geltungsbereich.");

const endSchema = z.object({
  reason: z.string().trim().min(1, "Bitte eine Begründung angeben.").max(500, "Die Begründung ist zu lang."),
});

const rulesSchema = z
  .object({
    maxRecords: z.number().int().min(1, "Mindestens 1 Datensatz.").max(1000, "Höchstens 1000 Datensätze."),
    maxWritesPerHour: z.number().int().min(0).max(10000, "Höchstens 10000 Schreibvorgänge."),
    workingHoursEnabled: z.boolean(),
    workingDays: workingHoursSchema.shape.days,
    workingStart: workingHoursSchema.shape.start,
    workingEnd: workingHoursSchema.shape.end,
    timezone: z.string().trim().min(1).refine(isValidTimezone, "Unbekannte Zeitzone."),
  })
  .refine((value) => value.workingStart < value.workingEnd, "Das Ende muss nach dem Beginn liegen.");

export function registerSafetyRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/admin/emergency", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    const [active, history] = await Promise.all([activeStops(deps.sql), stopHistory(deps.sql)]);
    return reply.send({ active, history });
  });

  /** Not-Aus auslösen: ohne Begründung, wirkt bei der nächsten MCP-Anfrage. */
  app.post<{ Body: unknown }>("/api/admin/emergency", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = startSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    let targetLabel: string | null = null;
    if (input.scope === "source") {
      const source = await getSource(deps.sql, input.sourceId);
      if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
      targetLabel = source.name;
    } else if (input.scope === "user") {
      const user = await getUser(deps.sql, input.userId);
      if (!user) return reply.code(404).send({ error: "not_found", message: "Person nicht gefunden." });
      targetLabel = userLabel(user);
    }
    const by = { id: session.user.id, label: userLabel(session.user) };
    try {
      const stop = await deps.sql.begin(async (tx) => {
        const created = await startStop(tx, {
          scope: input.scope,
          sourceId: input.scope === "source" ? input.sourceId : null,
          userId: input.scope === "user" ? input.userId : null,
          by,
          reason: input.reason ?? null,
          revokeConnections: input.scope === "source" ? false : input.revokeConnections,
        });
        await appendAuditTx(tx, {
          category: "admin",
          action: "emergency.started",
          actorUserId: by.id,
          actorLabel: by.label,
          targetType: input.scope === "global" ? "system" : input.scope,
          targetId: input.scope === "source" ? input.sourceId : input.scope === "user" ? input.userId : null,
          details: {
            scope: input.scope,
            ...(targetLabel ? { target: targetLabel } : {}),
            ...(input.reason ? { reason: input.reason } : {}),
            revokedConnections: created.revokedConnections,
          },
        });
        return created;
      });
      return reply.send({ stop });
    } catch (error) {
      if (error instanceof StopConflict) return reply.code(409).send({ error: "conflict", message: error.message });
      throw error;
    }
  });

  /** Not-Aus aufheben: jeder Admin, mit Begründung. */
  app.post<{ Params: { id: string }; Body: unknown }>("/api/admin/emergency/:id/end", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = endSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const existing = z.uuid().safeParse(request.params.id).success ? await getStop(deps.sql, request.params.id) : null;
    if (!existing || existing.endedAt) {
      return reply.code(404).send({ error: "not_found", message: "Kein aktiver Not-Aus mit dieser Kennung." });
    }
    const by = { id: session.user.id, label: userLabel(session.user) };
    const stop = await deps.sql.begin(async (tx) => {
      const ended = await endStop(tx, existing.id, { by, reason: parsed.data.reason });
      if (ended) {
        await appendAuditTx(tx, {
          category: "admin",
          action: "emergency.ended",
          actorUserId: by.id,
          actorLabel: by.label,
          targetType: existing.scope === "global" ? "system" : existing.scope,
          targetId: existing.sourceId ?? existing.userId,
          details: {
            scope: existing.scope,
            ...(existing.targetLabel ? { target: existing.targetLabel } : {}),
            reason: parsed.data.reason,
            startedAt: existing.startedAt,
          },
        });
      }
      return ended;
    });
    if (!stop) return reply.code(404).send({ error: "not_found", message: "Kein aktiver Not-Aus mit dieser Kennung." });
    return reply.send({ stop });
  });

  app.get("/api/admin/rules", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    return reply.send({ rules: await getRuleSettings(deps.sql) });
  });

  /** Globale Sperrregeln ändern. Abweichungen pro MCP bleiben stehen; es gilt immer der strengere Wert. */
  app.put<{ Body: unknown }>("/api/admin/rules", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = rulesSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const before = await getRuleSettings(deps.sql);
    const input = { ...parsed.data, workingDays: [...new Set(parsed.data.workingDays)].sort((a, b) => a - b) };
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(input) as (keyof typeof input)[]) {
      if (JSON.stringify(before[key]) !== JSON.stringify(input[key])) changes[key] = { from: before[key], to: input[key] };
    }
    if (Object.keys(changes).length > 0) {
      await deps.sql.begin(async (tx) => {
        await saveRuleSettings(tx, input, session.user.id);
        await appendAuditTx(tx, {
          category: "admin",
          action: "rules.changed",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "rules",
          targetId: null,
          details: { changes },
        });
      });
    }
    return reply.send({ rules: await getRuleSettings(deps.sql) });
  });
}
