import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { connectorFor } from "../../connectors/registry.js";
import { LEVEL_RANK, type ActionLevel, type Classification, type SourceKind } from "../../connectors/types.js";
import { areaCapabilities, loadAreaLimits, type AreaLevel } from "../../mcp/limits.js";
import { firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Grenze pro Bereich (Admin-Ebene, KONZEPT.md, Abschnitt 8, „Überarbeitung“): höchstens eine Stufe und einzeln
 * abgeschaltete Aktionen. "inherit" entfernt die eigene Zeile, dann gilt der Elternbereich bzw. die Quelle.
 * Jede Änderung wirkt sofort auf alle MCPs und steht einzeln im Log.
 */

const limitSchema = z.object({
  level: z.enum(["none", "read", "draft", "execute", "inherit"], "Unbekannte Stufe."),
  disabledActions: z
    .array(z.string().min(1).max(100))
    .max(200)
    .transform((ids) => [...new Set(ids)].sort())
    .optional(),
});

interface ObjectInfo {
  id: string;
  name: string;
  kind: string;
  classification: Classification;
  metadata: Record<string, unknown>;
  missing_since: Date | null;
  source_id: string;
  source_name: string;
  source_kind: SourceKind;
  access_level: ActionLevel;
}

export function registerAreaRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.put<{ Params: { id: string }; Body: unknown }>("/api/admin/areas/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    if (!z.uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "not_found", message: "Bereich nicht gefunden." });
    const parsed = limitSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });

    const [object] = await deps.sql<ObjectInfo[]>`
      select o.id, o.name, o.kind, o.classification, o.metadata, o.missing_since, o.source_id, s.name as source_name, s.kind as source_kind, s.access_level
      from source_objects o join sources s on s.id = o.source_id where o.id = ${request.params.id}`;
    if (!object) return reply.code(404).send({ error: "not_found", message: "Bereich nicht gefunden." });

    const connector = connectorFor(object.source_kind);
    const known = new Set(connector.actions.map((action) => action.id));
    const disabled = parsed.data.disabledActions;
    if (disabled?.some((id) => !known.has(id))) return reply.code(400).send({ error: "invalid", message: "Unbekannte Aktion." });

    const level = parsed.data.level;
    if (level !== "inherit" && level !== "none") {
      const caps = areaCapabilities(
        { classification: object.classification, missingSince: object.missing_since?.toISOString() ?? null, metadata: object.metadata, kind: object.kind },
        { kind: object.source_kind, accessLevel: object.access_level },
      );
      if (!caps.canRead) return reply.code(400).send({ error: "not_available", message: `Nicht möglich (${caps.readReason}).` });
      if (LEVEL_RANK[level] >= LEVEL_RANK.draft && !caps.canWrite) {
        return reply.code(400).send({ error: "not_available", message: `Schreiben ist hier nicht möglich (${caps.writeReason}).` });
      }
      if (level === "execute" && !caps.canExecute) {
        return reply.code(400).send({ error: "not_available", message: `Ausführen ist hier nicht möglich (${caps.executeReason}).` });
      }
    }

    const changed = await deps.sql.begin(async (tx) => {
      const before = (await loadAreaLimits(tx, [object.source_id])).get(object.id);
      const [own] = await tx<{ max_level: AreaLevel; disabled_actions: string[] }[]>`
        select max_level, disabled_actions from area_limits where object_id = ${object.id} for update`;
      if (level === "inherit") {
        if (!own) return false;
        await tx`delete from area_limits where object_id = ${object.id}`;
      } else {
        // Ohne Angabe bleiben die abgeschalteten Aktionen, wie sie gerade gelten (eigen oder geerbt).
        const actions = disabled ?? before?.disabledActions ?? [];
        if (own && own.max_level === level && JSON.stringify([...own.disabled_actions].sort()) === JSON.stringify(actions)) return false;
        await tx`
          insert into area_limits (object_id, max_level, disabled_actions, set_by)
          values (${object.id}, ${level}, ${actions}::text[], ${session.user.id})
          on conflict (object_id) do update set
            max_level = excluded.max_level, disabled_actions = excluded.disabled_actions, set_by = excluded.set_by, set_at = now()`;
      }
      const after = (await loadAreaLimits(tx, [object.source_id])).get(object.id);
      const label = (id: string) => connector.actions.find((action) => action.id === id)?.label ?? id;
      await appendAuditTx(tx, {
        category: "admin",
        action: "area.limit_changed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "object",
        targetId: object.id,
        details: {
          source: object.source_name,
          object: object.name,
          objectId: object.id,
          from: own?.max_level ?? null,
          to: level === "inherit" ? null : level,
          effective: after?.level ?? "none",
          ...(after?.disabledActions.length ? { disabledActions: after.disabledActions.map(label) } : {}),
        },
      });
      return true;
    });
    return reply.send({ changed, limit: (await loadAreaLimits(deps.sql, [object.source_id])).get(object.id) });
  });
}
