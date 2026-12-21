import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel, type AnySql, type User } from "../../auth/users.js";
import { connectorFor } from "../../connectors/registry.js";
import { LEVEL_LABELS } from "../../connectors/types.js";
import {
  activationFor,
  applyScope,
  approvalDenied,
  createMcp,
  getMcp,
  listMcps,
  requestScope,
  setAlarmOverrides,
  setMcpRules,
  setMcpStatus,
  TEMPLATE_LABELS,
  TEMPLATES,
  type Mcp,
  type McpRules,
  type McpScope,
  type McpTemplate,
} from "../../mcp/mcps.js";
import { AREA_LEVELS, type AreaLevel } from "../../mcp/limits.js";
import {
  actionKey,
  BLOCKER_LABELS,
  effectiveRights,
  loadScopeContext,
  scopeExpands,
  templateHasExecute,
  type ScopeContext,
} from "../../mcp/permissions.js";
import { MAX_NETWORKS, normalizeNetwork } from "../../safety/networks.js";
import { describeHours, effectiveRules, getRuleSettings } from "../../safety/rules.js";
import { describeOverride, getAlarmRules, MCP_RULES, ruleForMcp, type AlarmOverrides } from "../../alarms/rules.js";
import { listConnections, revokeGrant } from "../../oauth/oauth.js";
import { baseUrl, currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";
import { mcpUrl } from "./oauth.js";
import { notifyReviewers, waitsForReviewer } from "../../notify/reviewers.js";
import type postgres from "postgres";

/**
 * Prüfer benachrichtigen (KONZEPT.md, Abschnitt 10): wenn ein MCP auf sie wartet, weil es keinen weiteren Admin gibt,
 * oder wenn er ohne zweite Person freigegeben wurde.
 */
export async function noticeReviewersForMcp(
  tx: postgres.TransactionSql,
  publicUrl: string | undefined,
  input: { mcpName: string; userId: string; userLabel: string; actor: User; outcome: "pending" | "unreviewed" | "none"; what: string; occasion: string },
): Promise<void> {
  if (input.outcome === "none") return;
  if (input.outcome === "pending" && !(await waitsForReviewer(tx, [input.userId, input.actor.id]))) return;
  await notifyReviewers(tx, publicUrl, {
    kind: input.outcome === "pending" ? "waiting" : "unreviewed",
    occasion: input.occasion,
    text:
      input.outcome === "pending"
        ? `${input.what} des MCP „${input.mcpName}“ von ${input.userLabel} wartet auf Ihre Freigabe (angefragt von ${userLabel(input.actor)}).`
        : `${input.what} des MCP „${input.mcpName}“ von ${input.userLabel} wurde von ${userLabel(input.actor)} ohne zweite Person freigegeben.`,
    path: `/?person=${input.userId}`,
    exclude: [input.actor.id],
  });
}

/**
 * MCPs verwalten (Admins), einsehen (Prüfer) und die eigenen MCPs mit Verbindungsadresse (alle).
 *
 * MCP-Ebene (KONZEPT.md, Abschnitt 8): Vorlage und Quellen schränken ein. Einschränken geht sofort. Wer den eigenen
 * MCP erweitert, braucht eine zweite Person; ⚡ braucht immer eine zweite Person. Bis zur Freigabe gilt die alte
 * Einstellung weiter.
 */

const templateSchema = z.enum(TEMPLATES as [McpTemplate, ...McpTemplate[]], "Unbekannte Vorlage.");
/** Aktionen pro Quelle ("<sourceId>:<action>"); ob es Quelle und Aktion gibt, prüft checkScope. */
const customActionsSchema = z
  .array(z.string().regex(/^[0-9a-f-]{36}:[a-z0-9_.-]+$/i, "Unbekannte Aktion."))
  .max(2000)
  .transform((keys) => [...new Set(keys)].sort());
const sourceIdsSchema = z.array(z.uuid()).max(500).nullable();
/** Stufe des MCP pro Bereich; leer = alles, was die Person darf. */
const objectLevelsSchema = z
  .record(z.uuid("Unbekannter Bereich."), z.enum(AREA_LEVELS as [AreaLevel, ...AreaLevel[]], "Unbekannte Stufe."))
  .refine((value) => Object.keys(value).length <= 5000, "Zu viele Bereiche.");

/** Gibt es die Quellen, Aktionen und Bereiche? Liefert sonst die Meldung. */
function checkScope(scope: McpScope, context: ScopeContext): string | null {
  const kinds = new Map(context.sources.map((source) => [source.id, source.kind]));
  for (const key of scope.customActions) {
    const [sourceId, actionId] = key.split(":") as [string, string];
    const kind = kinds.get(sourceId);
    if (!kind || !connectorFor(kind).actions.some((action) => action.id === actionId)) return "Unbekannte Aktion.";
    if (key !== actionKey(sourceId, actionId)) return "Unbekannte Aktion.";
  }
  const objects = new Set(context.objects.map((object) => object.id));
  if (Object.keys(scope.objectLevels).some((id) => !objects.has(id))) return "Unbekannter Bereich.";
  return null;
}

const timeSchema = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$/, "Uhrzeit als HH:MM.");
export const workingHoursSchema = z
  .object({
    days: z.array(z.number().int().min(1).max(7)).min(1, "Mindestens ein Wochentag.").max(7),
    start: timeSchema,
    end: timeSchema,
  })
  .refine((value) => value.start < value.end, "Das Ende muss nach dem Beginn liegen.");

const networksSchema = z
  .array(
    z.string().transform((value, context) => {
      const network = normalizeNetwork(value);
      if (network) return network;
      context.addIssue({ code: "custom", message: `„${value.slice(0, 60)}“ ist keine gültige Adresse und kein gültiges Netz, z.B. 203.0.113.7 oder 203.0.113.0/24.` });
      return z.NEVER;
    }),
  )
  .max(MAX_NETWORKS, `Höchstens ${MAX_NETWORKS} Netze pro MCP.`)
  .transform((networks) => [...new Set(networks)]);

const rulesSchema = z.object({
  maxRecords: z.number().int().min(1).max(1000).nullable(),
  maxWritesPerHour: z.number().int().min(0).max(10000).nullable(),
  workingHours: workingHoursSchema.nullable(),
  /** Fehlt die Angabe, bleibt die bisherige: Eine alte Oberfläche im Browser hebt so keine Beschränkung auf. */
  allowedNetworks: networksSchema.optional(),
});

const createSchema = z.object({
  userId: z.uuid("Bitte eine Person auswählen."),
  name: z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang."),
  template: templateSchema.default("read_only"),
  customActions: customActionsSchema.default([]),
  sourceIds: sourceIdsSchema.default(null),
  objectLevels: objectLevelsSchema.default({}),
});

const overrideSchema = z.union([
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    threshold: z.number().int().min(1, "Die Schwelle muss mindestens 1 sein.").max(100000),
    minimum: z.number().int().min(1).max(100000).nullable().optional(),
  }),
]);
export const alarmOverridesSchema = z
  .object({ unusual_queries: overrideSchema.nullable().optional(), personal_queries: overrideSchema.nullable().optional() })
  .strict()
  .transform((value) => {
    const result: AlarmOverrides = {};
    if (value.unusual_queries) result.unusual_queries = value.unusual_queries;
    if (value.personal_queries) result.personal_queries = value.personal_queries;
    return result;
  });

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    status: z.enum(["active", "disabled"]).optional(),
    /** Pflicht beim Wiedereinschalten eines MCP, den eine Regel gesperrt hat. */
    reason: z.string().trim().max(500, "Die Begründung ist zu lang.").optional(),
    alarmOverrides: alarmOverridesSchema.optional(),
    template: templateSchema.optional(),
    customActions: customActionsSchema.optional(),
    sourceIds: sourceIdsSchema.optional(),
    objectLevels: objectLevelsSchema.optional(),
    rules: rulesSchema.optional(),
  })
  .refine(
    (value) => Object.entries(value).some(([key, entry]) => key !== "reason" && entry !== undefined),
    "Keine Änderung angegeben.",
  );

function scopeOf(mcp: Pick<Mcp, "template" | "customActions" | "sourceIds" | "objectLevels">): McpScope {
  return { template: mcp.template, customActions: mcp.customActions, sourceIds: mcp.sourceIds, objectLevels: mcp.objectLevels };
}

function withUrl(request: FastifyRequest, deps: AppDeps, mcp: Mcp) {
  return {
    ...mcp,
    url: mcpUrl(baseUrl(request, deps), mcp.id),
    templateLabel: TEMPLATE_LABELS[mcp.template],
    pendingTemplateLabel: mcp.pendingChange ? TEMPLATE_LABELS[mcp.pendingChange.template] : null,
  };
}

/**
 * Wieder einschalten ist eine neue Freigabe: den eigenen MCP und jeden mit ⚡ gibt eine zweite Person frei.
 * Bei einem MCP, den eine Regel gesperrt hat, mit Begründung (KONZEPT.md, Abschnitt 9).
 */
export async function reenableMcp(
  tx: AnySql,
  actor: User,
  mcp: Mcp,
  reason: string | null,
  publicUrl?: string,
): Promise<"active" | "pending"> {
  const { sources } = await loadScopeContext(tx);
  const activation = await activationFor(tx, actor, mcp.userId, { execute: templateHasExecute(mcp, sources) });
  await setMcpStatus(tx, mcp.id, activation);
  await appendAuditTx(tx as import("postgres").TransactionSql, {
    category: "admin",
    action: activation.status === "active" ? "mcp.enabled" : "mcp.enable_requested",
    actorUserId: actor.id,
    actorLabel: userLabel(actor),
    targetType: "mcp",
    targetId: mcp.id,
    details: {
      mcp: mcp.name,
      user: mcp.userLabel,
      ...(reason ? { reason } : {}),
      ...(mcp.autoDisabled ? { automaticRule: mcp.autoDisabled.rule } : {}),
      ...(activation.status === "active" && activation.withoutSecondPerson ? { withoutSecondPerson: true } : {}),
    },
  });
  await noticeReviewersForMcp(tx as postgres.TransactionSql, publicUrl, {
    mcpName: mcp.name,
    userId: mcp.userId,
    userLabel: mcp.userLabel,
    actor,
    outcome: activation.status === "pending" ? "pending" : activation.withoutSecondPerson ? "unreviewed" : "none",
    what: "Das Einschalten",
    occasion: "mcp.enabled",
  });
  return activation.status;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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

    const scope: McpScope = {
      template: parsed.data.template,
      customActions: parsed.data.template === "custom" ? parsed.data.customActions : [],
      sourceIds: parsed.data.sourceIds,
      objectLevels: parsed.data.objectLevels,
    };
    const context = await loadScopeContext(deps.sql);
    const problem = checkScope(scope, context);
    if (problem) return reply.code(400).send({ error: "invalid", message: problem });
    const execute = templateHasExecute(scope, context.sources);
    const id = await deps.sql.begin(async (tx) => {
      const activation = await activationFor(tx, session.user, owner.id, { execute });
      const id = await createMcp(tx, { ...scope, userId: owner.id, name: parsed.data.name, createdBy: session.user.id, activation });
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
          ...(scope.template === "custom" ? { customActions: scope.customActions } : {}),
          ...(scope.sourceIds ? { sourceIds: scope.sourceIds } : {}),
          ...(Object.keys(scope.objectLevels).length ? { objectLevels: scope.objectLevels } : {}),
          ...(execute ? { execute: true } : {}),
          status: activation.status,
          userId: owner.id,
          ...(activation.status === "active" && activation.withoutSecondPerson ? { withoutSecondPerson: true } : {}),
        },
      });
      await noticeReviewersForMcp(tx, deps.config.PUBLIC_URL, {
        mcpName: parsed.data.name,
        userId: owner.id,
        userLabel: userLabel(owner),
        actor: session.user,
        outcome: activation.status === "pending" ? "pending" : activation.withoutSecondPerson ? "unreviewed" : "none",
        what: "Die Freigabe",
        occasion: "mcp.created",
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

    const failed = await deps.sql.begin(async (tx) => {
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
        if (mcp.autoDisabled && !parsed.data.reason) {
          throw new HttpError(400, "Diesen MCP hat eine Regel gesperrt. Bitte eine Begründung angeben.");
        }
        await reenableMcp(tx, session.user, mcp, parsed.data.reason ?? null, deps.config.PUBLIC_URL);
      }
      if (parsed.data.alarmOverrides) {
        const next = parsed.data.alarmOverrides;
        if (JSON.stringify(next) !== JSON.stringify(mcp.alarmOverrides)) {
          await setAlarmOverrides(tx, mcp.id, next);
          await appendAuditTx(tx, {
            category: "admin",
            action: "mcp.alarm_overrides_changed",
            ...actorOf(session.user),
            targetType: "mcp",
            targetId: mcp.id,
            details: { mcp: mcp.name, user: mcp.userLabel, from: mcp.alarmOverrides, to: next },
          });
        }
      }
      if (
        parsed.data.template !== undefined ||
        parsed.data.customActions !== undefined ||
        parsed.data.sourceIds !== undefined ||
        parsed.data.objectLevels !== undefined
      ) {
        const template = parsed.data.template ?? mcp.template;
        const next: McpScope = {
          template,
          customActions: template === "custom" ? (parsed.data.customActions ?? mcp.customActions) : [],
          sourceIds: parsed.data.sourceIds !== undefined ? parsed.data.sourceIds : mcp.sourceIds,
          objectLevels: parsed.data.objectLevels ?? mcp.objectLevels,
        };
        const context = await loadScopeContext(tx);
        const problem = checkScope(next, context);
        if (problem) throw new HttpError(400, problem);
        const { expands, addsExecute } = scopeExpands(scopeOf(mcp), next, context);
        const details = { mcp: mcp.name, user: mcp.userLabel, from: scopeOf(mcp), to: next };
        if (!expands) {
          await applyScope(tx, mcp.id, next);
          await appendAuditTx(tx, { category: "admin", action: "mcp.scope_changed", ...actorOf(session.user), targetType: "mcp", targetId: mcp.id, details });
        } else {
          // Erweitern: der eigene MCP und alles mit ⚡ braucht eine zweite Person.
          const outcome =
            mcp.userId === session.user.id || addsExecute
              ? await activationFor(tx, session.user, mcp.userId, { execute: true })
              : ({ status: "active", approvedBy: session.user.id, withoutSecondPerson: false } as const);
          if (outcome.status === "pending") {
            await requestScope(tx, mcp.id, next, session.user.id);
            await appendAuditTx(tx, { category: "admin", action: "mcp.scope_requested", ...actorOf(session.user), targetType: "mcp", targetId: mcp.id, details });
            await noticeReviewersForMcp(tx, deps.config.PUBLIC_URL, {
              mcpName: mcp.name,
              userId: mcp.userId,
              userLabel: mcp.userLabel,
              actor: session.user,
              outcome: "pending",
              what: "Die Erweiterung",
              occasion: "mcp.scope_requested",
            });
          } else {
            await applyScope(tx, mcp.id, next);
            if (outcome.withoutSecondPerson) await tx`update mcps set approved_without_second_person = true where id = ${mcp.id}`;
            await appendAuditTx(tx, {
              category: "admin",
              action: "mcp.scope_changed",
              ...actorOf(session.user),
              targetType: "mcp",
              targetId: mcp.id,
              details: { ...details, ...(outcome.withoutSecondPerson ? { withoutSecondPerson: true } : {}) },
            });
            if (outcome.withoutSecondPerson) {
              await noticeReviewersForMcp(tx, deps.config.PUBLIC_URL, {
                mcpName: mcp.name,
                userId: mcp.userId,
                userLabel: mcp.userLabel,
                actor: session.user,
                outcome: "unreviewed",
                what: "Die Erweiterung",
                occasion: "mcp.scope_changed",
              });
            }
          }
        }
      }
      if (parsed.data.rules) {
        const settings = await getRuleSettings(tx);
        const rules: McpRules = { ...parsed.data.rules, allowedNetworks: parsed.data.rules.allowedNetworks ?? mcp.allowedNetworks };
        // Pro MCP nur strenger als global.
        if (rules.maxRecords !== null && rules.maxRecords > settings.maxRecords) {
          throw new HttpError(400, `Pro MCP nur strenger als global: höchstens ${settings.maxRecords} Datensätze.`);
        }
        if (rules.maxWritesPerHour !== null && rules.maxWritesPerHour > settings.maxWritesPerHour) {
          throw new HttpError(400, `Pro MCP nur strenger als global: höchstens ${settings.maxWritesPerHour} Schreibvorgänge pro Stunde.`);
        }
        await setMcpRules(tx, mcp.id, rules);
        await appendAuditTx(tx, {
          category: "admin",
          action: "mcp.rules_changed",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: {
            mcp: mcp.name,
            user: mcp.userLabel,
            from: {
              maxRecords: mcp.maxRecords,
              maxWritesPerHour: mcp.maxWritesPerHour,
              workingHours: mcp.workingHours,
              allowedNetworks: mcp.allowedNetworks,
            },
            to: rules,
          },
        });
      }
    }).catch((error: unknown) => {
      if (error instanceof HttpError) return error;
      throw error;
    });
    if (failed instanceof HttpError) return reply.code(failed.status).send({ error: "invalid", message: failed.message });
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
      if (mcp.pendingChange) {
        await applyScope(tx, mcp.id, mcp.pendingChange);
        await appendAuditTx(tx, {
          category: "admin",
          action: "mcp.scope_approved",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: { mcp: mcp.name, user: mcp.userLabel, role: session.user.role, from: scopeOf(mcp), to: mcp.pendingChange },
        });
      }
      if (mcp.status === "pending") {
        await setMcpStatus(tx, mcp.id, { status: "active", approvedBy: session.user.id, withoutSecondPerson: false });
        await appendAuditTx(tx, {
          category: "admin",
          action: "mcp.approved",
          ...actorOf(session.user),
          targetType: "mcp",
          targetId: mcp.id,
          details: { mcp: mcp.name, user: mcp.userLabel, role: session.user.role },
        });
      }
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
        details: { mcp: mcp.name, user: mcp.userLabel, userId: mcp.userId },
      });
    });
    return reply.send({ ok: true });
  });

  /** Wartende Erweiterung verwerfen (jeder Admin): Es bleibt bei der bisherigen Einstellung. */
  app.post<{ Params: { id: string } }>("/api/admin/mcps/:id/discard-change", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const mcp = z.uuid().safeParse(request.params.id).success ? await getMcp(deps.sql, request.params.id) : null;
    if (!mcp?.pendingChange) return reply.code(404).send({ error: "not_found", message: "Keine wartende Änderung." });
    await deps.sql.begin(async (tx) => {
      await applyScope(tx, mcp.id, scopeOf(mcp));
      await appendAuditTx(tx, {
        category: "admin",
        action: "mcp.scope_discarded",
        ...actorOf(session.user),
        targetType: "mcp",
        targetId: mcp.id,
        details: { mcp: mcp.name, user: mcp.userLabel, discarded: mcp.pendingChange },
      });
    });
    return reply.send({ mcp: withUrl(request, deps, (await getMcp(deps.sql, mcp.id))!) });
  });

  /**
   * Ansicht „effektive Rechte“: pro Objekt 👁 ✏️ ⚡ mit der Ebene, die sperrt, und die Werkzeuge, wie die KI sie sieht.
   * Gerechnet mit derselben Funktion wie am MCP-Endpunkt. Für Admins, Prüfer und die Person selbst.
   */
  app.get<{ Params: { id: string } }>("/api/mcps/:id/effective", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const mcp = z.uuid().safeParse(request.params.id).success ? await getMcp(deps.sql, request.params.id) : null;
    const allowed = mcp && (session.user.role === "admin" || session.user.role === "pruefer" || mcp.userId === session.user.id);
    if (!mcp || !allowed) return reply.code(404).send({ error: "not_found", message: "MCP nicht gefunden." });
    const [rights, settings, alarmRules] = await Promise.all([
      effectiveRights(deps.sql, { userId: mcp.userId, scope: scopeOf(mcp) }),
      getRuleSettings(deps.sql),
      getAlarmRules(deps.sql),
    ]);
    const rules = effectiveRules(settings, mcp);
    const cell = (value: { allowed: boolean; blockedBy: keyof typeof BLOCKER_LABELS | null; reason: string | null }) => ({
      ...value,
      blockedByLabel: value.blockedBy ? BLOCKER_LABELS[value.blockedBy] : null,
    });
    return reply.send({
      mcp: { id: mcp.id, name: mcp.name, status: mcp.status, templateLabel: TEMPLATE_LABELS[mcp.template], autoDisabled: mcp.autoDisabled },
      stop: rights.stop,
      // Ein MCP, der nicht aktiv ist, verbindet sich gar nicht erst.
      inactive: mcp.status !== "active",
      // Prüfer sehen keine Namen von Ordnern in persönlichen Postfächern (KONZEPT.md, Abschnitt 10).
      hiddenPersonalFolders:
        session.user.role === "pruefer" ? rights.objects.filter((entry) => entry.object.ownerUserId && entry.object.parentId).length : 0,
      objects: rights.objects
        .filter((entry) => session.user.role !== "pruefer" || !(entry.object.ownerUserId && entry.object.parentId))
        .map((entry) => ({
        objectId: entry.object.id,
        object: entry.object.name,
        source: entry.sourceName,
        classification: entry.object.classification,
        read: cell(entry.read),
        draft: cell(entry.draft),
        execute: cell(entry.execute),
      })),
      tools: rights.tools.map(({ tool, action, connector }) => ({
        name: tool.name,
        title: tool.title,
        level: action.level,
        levelLabel: LEVEL_LABELS[action.level],
        action: action.label,
        source: connector.label,
      })),
      rules: {
        maxRecords: rules.maxRecords,
        maxWritesPerHour: rules.maxWritesPerHour,
        workingHours: rules.windows.map((window) => `${describeHours(window.hours)} (${window.label})`),
        timezone: rules.timezone,
        allowedNetworks: mcp.allowedNetworks,
      },
      // Alarmregeln für diesen MCP, mit Abweichung (KONZEPT.md, Abschnitt 9).
      alarms: alarmRules
        .filter((rule) => MCP_RULES.includes(rule.rule))
        .map((rule) => {
          const override = mcp.alarmOverrides[rule.rule as keyof AlarmOverrides];
          const effective = ruleForMcp(rule, mcp.alarmOverrides);
          return {
            rule: rule.rule,
            label: rule.label,
            enabled: effective.enabled,
            override: override ? describeOverride(rule.rule, override) : null,
          };
        }),
    });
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
