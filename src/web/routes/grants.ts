import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import { LEVEL_RANK, type ActionLevel, type Classification, type SourceKind } from "../../connectors/types.js";
import { listGrants, objectCapabilities, setGrant } from "../../mcp/grants.js";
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
    level: z.enum(["none", "read", "draft", "execute"]).optional(),
    read: z.boolean().optional(),
    write: z.boolean().optional(),
    execute: z.boolean().optional(),
  })
  .refine((value) => value.level !== undefined || value.read !== undefined, "Bitte die Stufe angeben.")
  .transform(({ userId, objectId, level, read, write, execute }) => {
    const resolved: ActionLevel | null =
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

const filterSchema = z.object({ userId: z.uuid().optional(), sourceId: z.uuid().optional() });

interface ObjectInfo {
  id: string;
  name: string;
  classification: Classification;
  missing_since: Date | null;
  metadata: Record<string, unknown>;
  source_name: string;
  kind: SourceKind;
  access_level: ActionLevel;
}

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
      select o.id, o.name, o.classification, o.missing_since, o.metadata, s.name as source_name, s.kind, s.access_level
      from source_objects o join sources s on s.id = o.source_id where o.id = ${input.objectId}`;
    if (!object) return reply.code(404).send({ error: "not_found", message: "Objekt nicht gefunden." });

    const caps = objectCapabilities(
      { classification: object.classification, missingSince: object.missing_since?.toISOString() ?? null, metadata: object.metadata },
      { kind: object.kind, accessLevel: object.access_level },
    );
    if (input.level && !caps.canRead) {
      return reply.code(400).send({
        error: "not_available",
        message: "Dieses Objekt ist nicht freigegeben (nicht eingestuft, gesperrt oder verschwunden).",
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
    const currentLevel: ActionLevel | null = current?.can_execute ? "execute" : current?.can_write ? "draft" : current?.can_read ? "read" : null;
    const rank = (level: ActionLevel | null) => (level ? LEVEL_RANK[level] : 0);
    let selfGranted = false;
    if (target.id === session.user.id && rank(input.level) > rank(currentLevel)) {
      const [others] = await deps.sql<{ count: number }[]>`
        select count(*)::int as count from users
        where role = 'admin' and active and password_hash is not null and id <> ${session.user.id}`;
      if ((others?.count ?? 0) > 0) {
        return reply.code(403).send({ error: "self", message: "Die eigenen Rechte erweitert ein anderer Admin." });
      }
      selfGranted = true;
    }

    const changed = await deps.sql.begin(async (tx) => {
      const before = await setGrant(tx, { ...input, grantedBy: session.user.id, selfGranted });
      if (before === input.level) return false;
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
          from: LEVEL_TO_FLAGS(before),
          to: LEVEL_TO_FLAGS(input.level),
          ...(selfGranted ? { selfGranted: true } : {}),
        },
      });
      return true;
    });
    return reply.send({ changed, grants: await listGrants(deps.sql, { userId: target.id }) });
  });

  /** Die eigenen Rechte, für „Meine MCPs“ (Transparenz). */
  app.get("/api/my/grants", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const rows = await deps.sql<
      { object_id: string; name: string; source_name: string; classification: Classification; can_read: boolean; can_write: boolean; can_execute: boolean; effective: boolean }[]
    >`
      select g.object_id, o.name, s.name as source_name, o.classification, g.can_read, g.can_write, g.can_execute,
        (o.classification in ('public', 'internal', 'personal') and o.missing_since is null) as effective
      from user_object_grants g join source_objects o on o.id = g.object_id join sources s on s.id = o.source_id
      where g.user_id = ${session.user.id}
      order by lower(s.name), lower(o.name)`;
    return reply.send({
      grants: rows.map((row) => ({
        objectId: row.object_id,
        object: row.name,
        source: row.source_name,
        classification: row.classification,
        read: row.can_read,
        write: row.can_write,
        execute: row.can_execute,
        // Ein gegebenes Recht wirkt nicht, solange das Objekt gesperrt oder verschwunden ist.
        effective: row.effective,
      })),
    });
  });
}
