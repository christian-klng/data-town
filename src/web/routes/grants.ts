import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import type { Classification, SourceKind } from "../../connectors/types.js";
import { listGrants, objectCapabilities, setGrant } from "../../mcp/grants.js";
import { currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Rechte pro Person auf Objekte (Mitarbeiter-Ebene). Jede Änderung wirkt sofort auf alle MCPs der Person und steht
 * einzeln im Log. Die eigenen Rechte erweitert ein anderer Admin; gibt es keinen, wird das Recht markiert.
 */

const grantSchema = z.object({
  userId: z.uuid("Unbekannte Person."),
  objectId: z.uuid("Unbekanntes Objekt."),
  read: z.boolean(),
  write: z.boolean().default(false),
});

const filterSchema = z.object({ userId: z.uuid().optional(), sourceId: z.uuid().optional() });

interface ObjectInfo {
  id: string;
  name: string;
  classification: Classification;
  missing_since: Date | null;
  source_name: string;
  kind: SourceKind;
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
    const input = { ...parsed.data, read: parsed.data.read || parsed.data.write };

    const target = await getUser(deps.sql, input.userId);
    if (!target) return reply.code(404).send({ error: "not_found", message: "Person nicht gefunden." });
    const [object] = await deps.sql<ObjectInfo[]>`
      select o.id, o.name, o.classification, o.missing_since, s.name as source_name, s.kind
      from source_objects o join sources s on s.id = o.source_id where o.id = ${input.objectId}`;
    if (!object) return reply.code(404).send({ error: "not_found", message: "Objekt nicht gefunden." });

    const caps = objectCapabilities(
      { classification: object.classification, missingSince: object.missing_since?.toISOString() ?? null },
      object.kind,
    );
    if (input.read && !caps.canRead) {
      return reply.code(400).send({
        error: "not_available",
        message: "Dieses Objekt ist nicht freigegeben (nicht eingestuft, gesperrt oder verschwunden).",
      });
    }
    if (input.write && !caps.canWrite) {
      return reply.code(400).send({ error: "not_available", message: "Schreiben ist für dieses Objekt nicht möglich." });
    }

    // Eigene Rechte: Einschränken geht immer, erweitern nur, wenn es keinen weiteren Admin gibt (dann markiert).
    let selfGranted = false;
    if (target.id === session.user.id && input.read) {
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
      if (before.read === input.read && before.write === input.write) return false;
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
          from: before,
          to: { read: input.read, write: input.write },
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
      { object_id: string; name: string; source_name: string; classification: Classification; can_read: boolean; can_write: boolean; effective: boolean }[]
    >`
      select g.object_id, o.name, s.name as source_name, o.classification, g.can_read, g.can_write,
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
        // Ein gegebenes Recht wirkt nicht, solange das Objekt gesperrt oder verschwunden ist.
        effective: row.effective,
      })),
    });
  });
}
