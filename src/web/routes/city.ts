import type { FastifyInstance } from "fastify";
import { ROLE_LABELS, userLabel } from "../../auth/users.js";
import { appPermissionsUrl } from "../../connectors/github/setup.js";
import { connectorFor } from "../../connectors/registry.js";
import { RELEASABLE, unavailableActions } from "../../connectors/types.js";
import { listAccounts } from "../../access/accounts.js";
import { expandGrants, listGrants, objectCapabilities } from "../../mcp/grants.js";
import { listMcps, TEMPLATE_LABELS } from "../../mcp/mcps.js";
import { countOpenTasks } from "../../alarms/tasks.js";
import { areaCapabilities, loadAreaLimits } from "../../mcp/limits.js";
import { actionKey } from "../../mcp/permissions.js";
import { activeStops } from "../../safety/emergency.js";
import { plainAddress } from "../../safety/networks.js";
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
  const config = source.config as { owner?: string; slug?: string; host?: string; mode?: string; url?: string; user?: string };
  if (source.kind === "github") return `GitHub App${config.owner ? ` · ${config.owner}` : ""}`;
  if (source.kind === "imap") return `IMAP · ${config.host ?? "?"} · ${config.mode === "app_password" ? "App-Passwort pro Person" : "Master-User"}`;
  if (source.kind === "nextcloud") {
    const host = config.url ? new URL(config.url).host : "?";
    return `Nextcloud · ${host} · Nutzer ${config.user ?? "?"}`;
  }
  if (connectorFor(source.kind).oauth) return `${connectorFor(source.kind).label} · ${String((source.config as { account?: string }).account ?? "?")}`;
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

    const [sources, ownGrants, mcps, connections, stops, accounts, limits] = await Promise.all([
      listSources(deps.sql),
      listGrants(deps.sql, full ? {} : { userId: viewer.id }),
      listMcps(deps.sql, full ? {} : { userId: viewer.id }),
      listConnections(deps.sql, full ? {} : { userId: viewer.id }),
      activeStops(deps.sql),
      listAccounts(deps.sql, full ? { includeRemoved: true } : { userId: viewer.id, includeRemoved: true }),
      loadAreaLimits(deps.sql),
    ]);
    // Objekte aller Quellen einmal laden; geerbte Rechte gelten wie eigene (Recht auf einen Ordner gilt darunter).
    const objectsBySource = new Map(
      await Promise.all(sources.map(async (source) => [source.id, await listObjects(deps.sql, source.id, full ? "all" : { userId: viewer.id })] as const)),
    );
    // Prüfer bekommen keine Namen von Ordnern in persönlichen Postfächern (KONZEPT.md, Abschnitt 10), nur eine
    // Zusammenfassung am Postfach. Admins brauchen die Namen für die Ausnahmen.
    const hideFolders = viewer.role === "pruefer";
    const personalSummary = new Map<string, { folders: number; exceptions: number; blocked: number }>();
    if (hideFolders) {
      for (const [sourceId, objects] of objectsBySource) {
        const roots = new Map(objects.filter((object) => object.ownerUserId && !object.parentId).map((object) => [object.id, object]));
        const byId = new Map(objects.map((object) => [object.id, object]));
        const rootOf = (object: (typeof objects)[number]): string | null => {
          let current = object;
          while (current.parentId) {
            const parent = byId.get(current.parentId);
            if (!parent) return null;
            current = parent;
          }
          return roots.has(current.id) ? current.id : null;
        };
        const kept = [];
        for (const object of objects) {
          const root = object.ownerUserId && object.parentId ? rootOf(object) : null;
          if (!root) {
            kept.push(object);
            continue;
          }
          const summary = personalSummary.get(root) ?? { folders: 0, exceptions: 0, blocked: 0 };
          summary.folders++;
          if (!object.inherited) {
            summary.exceptions++;
            if (object.classification === "blocked") summary.blocked++;
          }
          personalSummary.set(root, summary);
        }
        objectsBySource.set(sourceId, kept);
      }
    }
    const visibleObjects = [...objectsBySource.values()].flat();
    const visibleIds = new Set(visibleObjects.map((object) => object.id));
    const grants = expandGrants(ownGrants, visibleObjects).filter((grant) => !hideFolders || visibleIds.has(grant.objectId));
    const stopView = (stop: (typeof stops)[number] | undefined) =>
      stop ? { id: stop.id, startedAt: stop.startedAt, startedByLabel: stop.startedByLabel, reason: stop.startReason } : null;
    const ownGranted = new Set(grants.filter((grant) => grant.read).map((grant) => grant.objectId));

    const sourceViews = [];
    for (const source of sources) {
      const areaOf = (id: string) => limits.get(id) ?? { level: source.accessLevel, disabledActions: [], own: false, inheritedFrom: "source" as const, configured: null };
      const objects = (objectsBySource.get(source.id) ?? [])
        .filter(
          (object) =>
            full || (ownGranted.has(object.id) && RELEASABLE.includes(object.classification) && !object.missingSince && areaOf(object.id).level !== null),
        )
        .map((object) => ({
          id: object.id,
          name: object.name,
          kind: object.kind,
          parentId: object.parentId,
          ownerUserId: object.ownerUserId,
          ...(hideFolders && object.ownerUserId && !object.parentId
            ? { personalSummary: personalSummary.get(object.id) ?? { folders: 0, exceptions: 0, blocked: 0 } }
            : {}),
          classification: object.classification,
          inherited: object.inherited,
          suggestion: full ? object.suggestion : null,
          looserThanParent: object.looserThanParent,
          missing: object.missingSince !== null,
          ...objectCapabilities(object, source, areaOf(object.id)),
          // Admin-Ebene: Grenze des Bereichs und was sich dort einstellen lässt.
          area: full
            ? {
                ...areaOf(object.id),
                ...areaCapabilities(object, source),
              }
            : null,
        }));
      const sourceAccounts = accounts
        .filter((account) => account.sourceId === source.id)
        .map((account) => ({
          id: account.id,
          userId: account.userId,
          userLabel: account.userLabel,
          login: account.login,
          origin: account.origin,
          state: account.state,
          hasSecret: account.hasSecret,
          checkStatus: account.checkStatus,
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
        maxAccessLevel: connectorFor(source.kind).maxAccessLevel ?? "execute",
        // Aktionskatalog des Connectors, für die Aktionen pro Bereich.
        actions: connectorFor(source.kind).actions.map((action) => ({
          id: action.id,
          label: action.label,
          level: action.level,
          unavailable: unavailableActions(source.healthChecks)[action.id] ?? null,
        })),
        mode: source.kind === "imap" ? ((source.config as { mode?: string }).mode ?? "master") : null,
        accounts: connectorFor(source.kind).verifyAccount ? sourceAccounts : null,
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
      viewer: { id: viewer.id, role: viewer.role, address: plainAddress(request.ip) },
      canEdit: viewer.role === "admin",
      sources: sourceViews,
      residents,
      grants,
      templates: TEMPLATE_LABELS,
      // Aktionskatalog für die Vorlage „Benutzerdefiniert“, pro Quelle.
      catalog: sources.map((source) => ({
        sourceId: source.id,
        kind: source.kind,
        label: source.name,
        actions: connectorFor(source.kind).actions.map((action) => ({ key: actionKey(source.id, action.id), label: action.label, level: action.level })),
      })),
      emergency: { global: stopView(stops.find((stop) => stop.scope === "global")) },
      // Zähler in der Navigation „Aufgaben“ (Admins und Prüfer).
      openTasks: full ? await countOpenTasks(deps.sql) : 0,
    });
  });
}
