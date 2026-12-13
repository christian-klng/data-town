import type { FastifyInstance } from "fastify";
import { ROLE_LABELS, userLabel } from "../../auth/users.js";
import { appPermissionsUrl } from "../../connectors/github/setup.js";
import { CONNECTORS, connectorFor } from "../../connectors/registry.js";
import { RELEASABLE } from "../../connectors/types.js";
import { listGrants, objectCapabilities } from "../../mcp/grants.js";
import { listMcps, TEMPLATE_LABELS } from "../../mcp/mcps.js";
import { actionKey } from "../../mcp/permissions.js";
import { activeStops } from "../../safety/emergency.js";
import { listConnections } from "../../oauth/oauth.js";
import { listObjects, listSources, type Source } from "../../sources/sources.js";
import { baseUrl, currentSession, type AppDeps } from "../context.js";
import { mcpUrl } from "./oauth.js";

/**
 * Alles, was die Stadt („Data Town“) zeigt, in einer Antwort: Quellen mit Objekten, Bewohner mit MCPs, Rechte.
 * - Admins und Prüfer sehen alles (Prüfer nur lesend).
 * - Mitarbeiter sehen nur sich selbst und nur die Objekte, auf die sie ein Recht haben.
 * Geändert wird über die einzelnen Schnittstellen (Rechte, Einstufung, MCPs, Quellen).
 */

function connectionLabel(source: Source): string {
  const config = source.config as { owner?: string; slug?: string };
  if (source.kind === "github") return `GitHub App${config.owner ? ` · ${config.owner}` : ""}`;
  return connectorFor(source.kind).label;
}

function initials(name: string): string {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? `${parts[0]![0]}${parts[parts.length - 1]![0]}` : (parts[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

export function registerCityRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/city", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const viewer = session.user;
    const full = viewer.role === "admin" || viewer.role === "pruefer";
    if (viewer.role === "admin" && !session.mfa) {
      return reply.code(403).send({ error: "mfa_required", message: "Admins brauchen eine Anmeldung mit zweitem Faktor." });
    }
    const base = baseUrl(request, deps);

    const [sources, grants, mcps, connections, stops] = await Promise.all([
      listSources(deps.sql),
      listGrants(deps.sql, full ? {} : { userId: viewer.id }),
      listMcps(deps.sql, full ? {} : { userId: viewer.id }),
      listConnections(deps.sql, full ? {} : { userId: viewer.id }),
      activeStops(deps.sql),
    ]);
    const stopView = (stop: (typeof stops)[number] | undefined) =>
      stop ? { id: stop.id, startedAt: stop.startedAt, startedByLabel: stop.startedByLabel, reason: stop.startReason } : null;
    const ownGranted = new Set(grants.filter((grant) => grant.read).map((grant) => grant.objectId));

    const sourceViews = [];
    for (const source of sources) {
      const objects = (await listObjects(deps.sql, source.id))
        .filter((object) => full || (ownGranted.has(object.id) && RELEASABLE.includes(object.classification) && !object.missingSince))
        .map((object) => ({
          id: object.id,
          name: object.name,
          kind: object.kind,
          parentId: null as string | null,
          classification: object.classification,
          missing: object.missingSince !== null,
          ...objectCapabilities(object, source),
        }));
      // Mitarbeiter sehen nur Quellen, in denen sie etwas dürfen.
      if (!full && objects.length === 0) continue;
      sourceViews.push({
        id: source.id,
        kind: source.kind,
        name: source.name,
        connection: connectionLabel(source),
        health: source.healthStatus,
        accessLevel: source.accessLevel,
        stop: stopView(stops.find((stop) => stop.scope === "source" && stop.sourceId === source.id)),
        ...(full
          ? {
              healthChecks: source.healthChecks,
              healthCheckedAt: source.healthCheckedAt,
              lastSyncAt: source.lastSyncAt,
              lastSyncError: source.lastSyncError,
              unclassifiedCount: source.counts.unclassified,
              missingCount: source.missingCount,
              installUrl: typeof source.config.htmlUrl === "string" ? `${source.config.htmlUrl}/installations/new` : null,
              permissionsUrl: source.kind === "github" ? appPermissionsUrl(source.config) : null,
              pendingAccessLevel: source.pendingAccessLevel,
              pendingAccessRequestedBy: source.pendingAccessRequestedBy,
              pendingAccessRequestedByLabel: source.pendingAccessRequestedByLabel,
              accessWithoutSecondPerson: source.accessWithoutSecondPerson,
            }
          : {}),
        objects,
      });
    }

    const users = full
      ? await deps.sql<{ id: string; email: string; display_name: string | null; role: keyof typeof ROLE_LABELS; active: boolean }[]>`
          select id, email, display_name, role, active from users
          where password_hash is not null or active
          order by lower(coalesce(display_name, email))`
      : [{ id: viewer.id, email: viewer.email, display_name: viewer.displayName, role: viewer.role, active: viewer.active }];

    const residents = users.map((user) => {
      const name = userLabel({ displayName: user.display_name, email: user.email });
      return {
        id: user.id,
        name,
        email: user.email,
        initials: initials(name),
        role: user.role,
        roleLabel: ROLE_LABELS[user.role],
        active: user.active,
        stop: stopView(stops.find((stop) => stop.scope === "user" && stop.userId === user.id)),
        mcps: mcps
          .filter((mcp) => mcp.userId === user.id)
          .map((mcp) => ({
            ...mcp,
            url: mcpUrl(base, mcp.id),
            templateLabel: TEMPLATE_LABELS[mcp.template],
            pendingTemplateLabel: mcp.pendingChange ? TEMPLATE_LABELS[mcp.pendingChange.template] : null,
            connectionList: connections.filter((connection) => connection.mcpId === mcp.id),
          })),
      };
    });

    return reply.send({
      viewer: { id: viewer.id, role: viewer.role },
      canEdit: viewer.role === "admin",
      sources: sourceViews,
      residents,
      grants,
      templates: TEMPLATE_LABELS,
      // Aktionskatalog für die Vorlage „Benutzerdefiniert“.
      catalog: Object.values(CONNECTORS).map((connector) => ({
        kind: connector.kind,
        label: connector.label,
        actions: connector.actions.map((action) => ({ key: actionKey(connector.kind, action.id), label: action.label, level: action.level })),
      })),
      emergency: { global: stopView(stops.find((stop) => stop.scope === "global")) },
    });
  });
}
