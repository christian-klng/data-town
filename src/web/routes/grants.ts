import { notifyReviewers } from "../../notify/reviewers.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel, type AnySql } from "../../auth/users.js";
import { LEVEL_RANK, RELEASABLE, type ActionLevel, type Classification, type SourceKind } from "../../connectors/types.js";
import { ACCESS_MODES, globalLevelFor } from "../../shared/access.js";
import { grantedObjects } from "../../mcp/permissions.js";
import { accessModeOf, grantLevelOf, inheritedLevel, listGrants, objectCapabilities, setGrant, setSourceAccess } from "../../mcp/grants.js";
import { loadAreaLimits } from "../../mcp/limits.js";
import { currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Rechte pro Person auf Objekte (Mitarbeiter-Ebene). Jede Änderung wirkt sofort auf alle MCPs der Person und steht
 * einzeln im Log. Die eigenen Rechte erweitert ein anderer Admin; gibt es keinen, wird das Recht markiert.
 */

/** Stufe als level ("none", "read", "draft", "execute") oder wie bisher als Schalter read/write/execute. */
const grantSchema = z
  .object({
    userId: z.uuid("Unbekannte Person."),
    objectId: z.uuid("Unbekanntes Objekt."),
    /** "inherit": eigene Zeile entfernen, es gilt wieder das Recht des Elternobjekts. */
    level: z.enum(["none", "read", "draft", "execute", "inherit"]).optional(),
    read: z.boolean().optional(),
    write: z.boolean().optional(),
    execute: z.boolean().optional(),
  })
  .refine((value) => value.level !== undefined || value.read !== undefined, "Bitte die Stufe angeben.")
  .transform(({ userId, objectId, level, read, write, execute }) => {
    const resolved: ActionLevel | null | "inherit" =
      level !== undefined
        ? level === "none"
          ? null
          : level
        : execute
          ? "execute"
          : write
            ? "draft"
            : read
              ? "read"
              : null;
    return { userId, objectId, level: resolved };
  });

const LEVEL_TO_FLAGS = (level: ActionLevel | null) => ({
  read: level !== null,
  write: level === "draft" || level === "execute",
  execute: level === "execute",
});

const accessSchema = z.object({ userId: z.uuid("Unbekannte Person."), sourceId: z.uuid("Unbekannte Quelle."), mode: z.enum(ACCESS_MODES) });

const filterSchema = z.object({ userId: z.uuid().optional(), sourceId: z.uuid().optional() });

interface ObjectInfo {
  id: string;
  name: string;
  classification: Classification;
  missing_since: Date | null;
  metadata: Record<string, unknown>;
  source_name: string;
  kind: SourceKind;
  object_kind: string;
  access_level: ActionLevel;
  parent_id: string | null;
  source_id: string;
}

const SELF_ERROR = { error: "self", message: "Die eigenen Rechte erweitert ein anderer Admin." };

async function hasOtherAdmin(sql: AnySql, userId: string): Promise<boolean> {
  const rows = await sql`select 1 from users where role = 'admin' and active and password_hash is not null and id <> ${userId} limit 1`;
  return rows.length > 0;
}

/** Bricht die Transaktion ab: Der eigene Zugriff würde sich erweitern. */
class SelfExpansion extends Error {}

export function registerGrantRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/admin/grants", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const parsed = filterSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    return reply.send({ grants: await listGrants(deps.sql, parsed.data) });
  });

  app.put<{ Body: unknown }>("/api/admin/grants", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = grantSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;

    const target = await getUser(deps.sql, input.userId);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Person nicht gefunden." });
    const [object] = await deps.sql<ObjectInfo[]>`
      select o.id, o.name, o.classification, o.missing_since, o.metadata, o.kind as object_kind, o.parent_id,
        o.source_id, s.name as source_name, s.kind, s.access_level
      from source_objects o join sources s on s.id = o.source_id where o.id = ${input.objectId}`;
    if (!object) return reply.code(404).send({ error: "not_found", message: "Objekt nicht gefunden." });
    if (input.level === "inherit" && !object.parent_id) {
      return reply.code(400).send({ error: "invalid", message: "Nur Unterobjekte können ein Recht erben." });
    }

    if ((await accessModeOf(deps.sql, target.id, object.source_id)) !== "custom") {
      return reply.code(409).send({ error: "not_custom", message: "Einzelne Rechte gibt es nur, wenn der Zugriff der Person auf „Angepasst“ steht." });
    }

    const area = (await loadAreaLimits(deps.sql, [object.source_id])).get(object.id) ?? { level: object.access_level };
    const caps = objectCapabilities(
      { classification: object.classification, missingSince: object.missing_since?.toISOString() ?? null, metadata: object.metadata, kind: object.object_kind },
      { kind: object.kind, accessLevel: object.access_level },
      area,
    );
    if (input.level && input.level !== "inherit" && !caps.canRead) {
      return reply.code(400).send({
        error: "not_available",
        message:
          caps.readReason === "im Bereich nicht erlaubt"
            ? "Der Bereich erlaubt hier nichts. Das stellt ein Admin im Quellen-Popup ohne gewählte Person ein."
            : "Dieses Objekt ist nicht freigegeben (nicht eingestuft, gesperrt oder verschwunden).",
      });
    }
    if ((input.level === "draft" || input.level === "execute") && !caps.canWrite) {
      return reply.code(400).send({ error: "not_available", message: `Schreiben ist für dieses Objekt nicht möglich (${caps.writeReason}).` });
    }
    if (input.level === "execute" && !caps.canExecute) {
      return reply.code(400).send({ error: "not_available", message: `Ausführen ist für dieses Objekt nicht möglich (${caps.executeReason}).` });
    }

    // Eigene Rechte: Einschränken geht immer, erweitern nur, wenn es keinen weiteren Admin gibt (dann markiert).
    const [current] = await deps.sql<{ can_read: boolean; can_write: boolean; can_execute: boolean }[]>`
      select can_read, can_write, can_execute from user_object_grants where user_id = ${target.id} and object_id = ${object.id}`;
    const fromParent = object.parent_id ? await inheritedLevel(deps.sql, target.id, object.id) : null;
    const ownLevel: ActionLevel | null = current?.can_execute ? "execute" : current?.can_write ? "draft" : current?.can_read ? "read" : null;
    // Wirksam ist die eigene Zeile, sonst das geerbte Recht.
    const currentLevel = current ? ownLevel : fromParent;
    const nextLevel = input.level === "inherit" ? fromParent : input.level;
    const rank = (level: ActionLevel | null) => (level ? LEVEL_RANK[level] : 0);
    let selfGranted = false;
    if (target.id === session.user.id && rank(nextLevel) > rank(currentLevel)) {
      if (await hasOtherAdmin(deps.sql, session.user.id)) return reply.code(403).send(SELF_ERROR);
      selfGranted = true;
    }

    const changed = await deps.sql.begin(async (tx) => {
      await setGrant(tx, { ...input, grantedBy: session.user.id, selfGranted });
      const [after] = await tx<{ can_read: boolean; can_write: boolean; can_execute: boolean }[]>`
        select can_read, can_write, can_execute from user_object_grants where user_id = ${target.id} and object_id = ${object.id}`;
      const same = (a: typeof current, b: typeof current) =>
        (!a && !b) || (a && b && a.can_read === b.can_read && a.can_write === b.can_write && a.can_execute === b.can_execute);
      if (same(current, after)) return false;
      await appendAuditTx(tx, {
        category: "admin",
        action: "grant.changed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: target.id,
        details: {
          user: userLabel(target),
          source: object.source_name,
          object: object.name,
          objectId: object.id,
          from: LEVEL_TO_FLAGS(currentLevel),
          to: LEVEL_TO_FLAGS(nextLevel),
          ...(input.level === "inherit" ? { inherit: true } : {}),
          ...(after && !after.can_read && fromParent ? { exception: true } : {}),
          ...(selfGranted ? { selfGranted: true } : {}),
        },
      });
      if (selfGranted) {
        await notifyReviewers(tx, deps.config.PUBLIC_URL, {
          kind: "unreviewed",
          occasion: "grant.changed",
          text: `${userLabel(session.user)} hat die eigenen Rechte in der Quelle „${object.source_name}“ ohne zweite Person erweitert.`,
          path: `/?person=${target.id}`,
        });
      }
      return true;
    });
    return reply.send({ changed, grants: await listGrants(deps.sql, { userId: target.id }) });
  });

  /** Zugriff einer Person auf eine Quelle: „Wie global“, „Angepasst“ oder „Kein Zugriff“. */
  app.put<{ Body: unknown }>("/api/admin/source-access", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = accessSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const target = await getUser(deps.sql, input.userId);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Person nicht gefunden." });
    const [source] = await deps.sql<{ name: string }[]>`select name from sources where id = ${input.sourceId}`;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });

    try {
      const changed = await deps.sql.begin(async (tx) => {
        const { from, expands } = await setSourceAccess(tx, { ...input, setBy: session.user.id });
        if (from === input.mode) return false;
        // Eigener Zugriff: wie bei einzelnen Rechten erweitert ihn ein anderer Admin; gibt es keinen, wird er markiert.
        const selfGranted = expands && target.id === session.user.id;
        if (selfGranted) {
          if (await hasOtherAdmin(tx, session.user.id)) throw new SelfExpansion();
          await tx`update user_source_access set self_granted = true where user_id = ${target.id} and source_id = ${input.sourceId}`;
        }
        await appendAuditTx(tx, {
          category: "admin",
          action: "access.changed",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "user",
          targetId: target.id,
          details: { user: userLabel(target), source: source.name, sourceId: input.sourceId, from, to: input.mode, ...(selfGranted ? { selfGranted: true } : {}) },
        });
        if (selfGranted) {
          await notifyReviewers(tx, deps.config.PUBLIC_URL, {
            kind: "unreviewed",
            occasion: "access.changed",
            text: `${userLabel(session.user)} hat den eigenen Zugriff auf die Quelle „${source.name}“ ohne zweite Person erweitert.`,
            path: `/?person=${target.id}`,
          });
        }
        return true;
      });
      return reply.send({ changed });
    } catch (error) {
      if (error instanceof SelfExpansion) return reply.code(403).send(SELF_ERROR);
      throw error;
    }
  });

  /** Die eigenen Rechte, für „Meine MCPs“ (Transparenz). */
  app.get("/api/my/grants", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const [rows, limits, sources] = await Promise.all([
      grantedObjects(deps.sql, session.user.id),
      loadAreaLimits(deps.sql),
      deps.sql<{ id: string; name: string }[]>`select id, name from sources`,
    ]);
    const sourceNames = new Map(sources.map((source) => [source.id, source.name]));
    const grants = rows
      .map((row) => {
        const limit = limits.get(row.id)?.level ?? null;
        const level = row.from_global
          ? globalLevelFor({ ownerUserId: row.owner_user_id }, limit, session.user.id)
          : grantLevelOf({ read: row.can_read, write: row.can_write, execute: row.can_execute });
        return {
          objectId: row.id,
          object: row.name,
          source: sourceNames.get(row.source_id) ?? "",
          classification: row.classification,
          ...LEVEL_TO_FLAGS(level),
          // Ein gegebenes Recht wirkt nicht, solange das Objekt gesperrt, im Bereich nicht erlaubt oder verschwunden ist.
          effective: RELEASABLE.includes(row.classification) && !row.missing_since && limit !== null,
        };
      })
      // Mitarbeiter erfahren über „Wie global“ nichts von Objekten, die nicht freigegeben sind.
      .filter((grant, index) => grant.read && (grant.effective || !rows[index]!.from_global))
      .sort((a, b) => a.source.localeCompare(b.source, "de") || a.object.localeCompare(b.object, "de"));
    return reply.send({ grants });
  });
}
