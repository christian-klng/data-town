import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { appendAuditTx, auditWhere, listAudit, personScope, type AuditCategory, type AuditFilter } from "../../audit/audit.js";
import { exportStream, type ExportFormat } from "../../audit/export.js";
import { buildReport } from "../../audit/report.js";
import { getRetention, RETENTION_MAX_DAYS, RETENTION_MIN_DAYS } from "../../audit/retention.js";
import { userLabel, type User } from "../../auth/users.js";
import { notifyReviewers } from "../../notify/reviewers.js";
import { getRuleSettings } from "../../safety/rules.js";
import { currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Mitbestimmung und Transparenz (KONZEPT.md, Abschnitt 10):
 * - Prüfbericht für Prüfer und Admins,
 * - „Mein Protokoll“ für alle Rollen,
 * - Export des Protokolls (Admins, Prüfer) und des eigenen Protokolls (alle) als CSV oder JSON mit Prüfwerten,
 * - Löschfrist: Admin schlägt vor, Prüfer stimmt zu.
 */

const CATEGORIES: AuditCategory[] = ["login", "admin", "system", "mcp"];

/** Arten in „Mein Protokoll“: Anmeldung, MCP-Aufrufe, Änderungen. */
const OWN_KINDS: Record<string, AuditCategory[]> = {
  login: ["login"],
  mcp: ["mcp"],
  changes: ["admin", "system"],
};

function parseDate(value: string | undefined): Date | undefined {
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined;
}

interface FilterQuery {
  category?: string;
  kind?: string;
  subject?: string;
  mcp?: string;
  from?: string;
  to?: string;
  format?: string;
  beforeId?: string;
  limit?: string;
}

/** Filter der Protokoll-Seite (Admins, Prüfer). */
function allFilter(query: FilterQuery): AuditFilter {
  return {
    category: CATEGORIES.includes(query.category as AuditCategory) ? (query.category as AuditCategory) : undefined,
    subjectId: z.uuid().safeParse(query.subject).success ? query.subject : undefined,
    from: parseDate(query.from),
    to: parseDate(query.to),
  };
}

/** Filter für „Mein Protokoll“: nur, was die Person betrifft, wahlweise nach Art und MCP. */
async function ownFilter(deps: AppDeps, user: User, query: FilterQuery): Promise<AuditFilter> {
  const person = await personScope(deps.sql, user.id);
  const mcp = z.uuid().safeParse(query.mcp).success && person.mcpIds.includes(query.mcp!) ? query.mcp : undefined;
  return {
    person: mcp ? { userId: user.id, mcpIds: [mcp] } : person,
    // Gefiltert auf einen MCP: nur Einträge zu ihm, nicht die eigenen Anmeldungen.
    subjectId: mcp,
    categories: query.kind ? OWN_KINDS[query.kind] : undefined,
    from: parseDate(query.from),
    to: parseDate(query.to),
  };
}

/** Lesbarer Filter für Vermerk und Kopf des Exports. */
function describeFilter(query: FilterQuery): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ["category", "kind", "subject", "mcp", "from", "to"] as const) {
    if (query[key]) result[key] = String(query[key]);
  }
  return result;
}

async function sendExport(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  user: User,
  scope: "all" | "own",
  filter: AuditFilter,
  query: FilterQuery,
): Promise<FastifyReply> {
  const format: ExportFormat = query.format === "json" ? "json" : "csv";
  const settings = await getRuleSettings(deps.sql);
  // Fester Endpunkt: Was nach dem Vermerk dazukommt, gehört nicht mehr zum Export.
  const { untilId, entries } = await deps.sql.begin(async (tx) => {
    const [max] = await tx<{ id: string | null }[]>`select max(id) as id from audit_log`;
    const untilId = Number(max?.id ?? 0);
    const [count] = await tx<{ n: number }[]>`
      select count(*)::int as n from (${listAuditIdsQuery(tx, filter, untilId)}) x`;
    await appendAuditTx(tx, {
      category: "admin",
      action: "audit.exported",
      actorUserId: user.id,
      actorLabel: userLabel(user),
      targetType: "user",
      targetId: user.id,
      details: {
        scope,
        format,
        entries: count!.n,
        filter: describeFilter(query),
        ...(query.from ? { from: query.from } : {}),
        ...(query.to ? { to: query.to } : {}),
      },
    });
    return { untilId, entries: count!.n };
  });
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `${scope === "all" ? "protokoll" : "mein-protokoll"}-${stamp}.${format}`;
  void reply
    .header("content-type", format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8")
    .header("content-disposition", `attachment; filename="${name}"`)
    .header("cache-control", "no-store");
  return reply.send(
    exportStream(deps.sql, { ...filter, untilId }, format, {
      scope,
      exportedAt: new Date().toISOString(),
      exportedBy: userLabel(user),
      filter: describeFilter(query),
      entries,
      timezone: settings.timezone,
    }),
  );
}

/** Kennungen der Einträge eines Filters bis zu einem Eintrag, für das Zählen. */
function listAuditIdsQuery(tx: import("postgres").TransactionSql, filter: AuditFilter, untilId: number) {
  return tx`select id from audit_log where id <= ${untilId} and ${auditWhere(tx, filter)}`;
}

const proposeSchema = z.object({
  days: z
    .number()
    .int("Ganze Tage, bitte.")
    .min(RETENTION_MIN_DAYS, `Mindestens ${RETENTION_MIN_DAYS} Tage.`)
    .max(RETENTION_MAX_DAYS, `Höchstens ${RETENTION_MAX_DAYS} Tage.`),
  reason: z.string().trim().max(500).optional(),
});

export function registerTransparencyRoutes(app: FastifyInstance, deps: AppDeps): void {
  // ---- Protokoll exportieren (Admins, Prüfer) ------------------------------------------------------------
  app.get<{ Querystring: FilterQuery }>("/api/audit/export", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    return sendExport(request, reply, deps, session.user, "all", allFilter(request.query), request.query);
  });

  // ---- Mein Protokoll (alle Rollen) ----------------------------------------------------------------------
  app.get<{ Querystring: FilterQuery }>("/api/my/audit", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const filter = await ownFilter(deps, session.user, request.query);
    const retention = await getRetention(deps.sql);
    const mcps = await deps.sql<{ id: string; name: string }[]>`
      select id, name from mcps where user_id = ${session.user.id} order by lower(name)`;
    return reply.send({
      entries: await listAudit(deps.sql, {
        ...filter,
        beforeId: Number(request.query.beforeId) || undefined,
        limit: Number(request.query.limit) || 50,
      }),
      retentionDays: retention.days,
      mcps,
    });
  });

  app.get<{ Querystring: FilterQuery }>("/api/my/audit/export", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    return sendExport(request, reply, deps, session.user, "own", await ownFilter(deps, session.user, request.query), request.query);
  });

  // ---- Prüfbericht ---------------------------------------------------------------------------------------
  app.get("/api/report", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send(await buildReport(deps.sql, deps.config.APP_VERSION));
  });

  // ---- Löschfrist ----------------------------------------------------------------------------------------
  app.get("/api/retention", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const [reviewers] = await deps.sql<{ n: number }[]>`
      select count(*)::int as n from users where role = 'pruefer' and active and password_hash is not null`;
    return reply.send({ retention: await getRetention(deps.sql), reviewers: reviewers?.n ?? 0, minDays: RETENTION_MIN_DAYS, maxDays: RETENTION_MAX_DAYS });
  });

  /** Admin schlägt eine neue Frist vor. Ein Prüfer stimmt zu; gibt es keinen, gilt sie sofort und ist markiert. */
  app.put<{ Body: unknown }>("/api/admin/retention", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = proposeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const { days, reason } = parsed.data;
    const current = await getRetention(deps.sql);
    if (days === current.days && !current.pending) {
      return reply.code(400).send({ error: "invalid", message: "Das ist schon die geltende Löschfrist." });
    }
    const actor = { actorUserId: session.user.id, actorLabel: userLabel(session.user) };
    const pending = await deps.sql.begin(async (tx) => {
      const [reviewers] = await tx<{ n: number }[]>`
        select count(*)::int as n from users where role = 'pruefer' and active and password_hash is not null`;
      const details = { from: current.days, to: days, ...(reason ? { reason } : {}) };
      if ((reviewers?.n ?? 0) === 0) {
        await tx`
          update audit_retention set days = ${days}, updated_at = now(), updated_by = ${session.user.id},
            updated_by_label = ${userLabel(session.user)}, approved_by_label = null, without_reviewer = true,
            pending_days = null, pending_by = null, pending_by_label = null, pending_at = null, pending_reason = null`;
        await appendAuditTx(tx, { category: "admin", action: "retention.changed", ...actor, targetType: "retention", details: { ...details, withoutReviewer: true } });
        return false;
      }
      await tx`
        update audit_retention set pending_days = ${days}, pending_by = ${session.user.id},
          pending_by_label = ${userLabel(session.user)}, pending_at = now(), pending_reason = ${reason ?? null}`;
      await appendAuditTx(tx, { category: "admin", action: "retention.requested", ...actor, targetType: "retention", details });
      await notifyReviewers(tx, deps.config.PUBLIC_URL, {
        kind: "waiting",
        occasion: "retention.requested",
        text: `${userLabel(session.user)} möchte die Löschfrist des Protokolls von ${current.days} auf ${days} Tage ändern${reason ? ` („${reason}“)` : ""}. Das wartet auf Ihre Zustimmung.`,
        path: "/regeln",
      });
      return true;
    });
    return reply.send({ pending, retention: await getRetention(deps.sql) });
  });

  /** Ein Prüfer stimmt der vorgeschlagenen Frist zu. */
  app.post("/api/admin/retention/approve", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["pruefer"]);
    if (!session) return;
    const current = await getRetention(deps.sql);
    if (!current.pending) return reply.code(404).send({ error: "not_found", message: "Es wartet keine Änderung der Löschfrist." });
    const pending = current.pending;
    await deps.sql.begin(async (tx) => {
      await tx`
        update audit_retention set days = ${pending.days}, updated_at = now(), updated_by = ${pending.byUserId},
          updated_by_label = ${pending.byLabel}, approved_by_label = ${userLabel(session.user)}, without_reviewer = false,
          pending_days = null, pending_by = null, pending_by_label = null, pending_at = null, pending_reason = null`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "retention.approved",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "retention",
        details: { from: current.days, to: pending.days, requestedBy: pending.byLabel, ...(pending.reason ? { reason: pending.reason } : {}) },
      });
    });
    return reply.send({ retention: await getRetention(deps.sql) });
  });

  /** Vorschlag verwerfen: ein Admin oder ein Prüfer (Ablehnen). */
  app.post("/api/admin/retention/discard", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    const current = await getRetention(deps.sql);
    if (!current.pending) return reply.code(404).send({ error: "not_found", message: "Es wartet keine Änderung der Löschfrist." });
    await deps.sql.begin(async (tx) => {
      await tx`
        update audit_retention set pending_days = null, pending_by = null, pending_by_label = null, pending_at = null,
          pending_reason = null`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "retention.discarded",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "retention",
        details: { from: current.days, to: current.pending!.days, role: session.user.role },
      });
    });
    return reply.send({ retention: await getRetention(deps.sql) });
  });
}
