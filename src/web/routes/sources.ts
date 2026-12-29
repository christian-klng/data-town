import { notifyReviewers, waitsForReviewer } from "../../notify/reviewers.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import { CONNECTORS, connectorFor } from "../../connectors/registry.js";
import { CLASSIFICATIONS, LEVEL_RANK, type ActionLevel, type Classification, type SourceKind } from "../../connectors/types.js";
import { nameSegment } from "../../connectors/http.js";
import { forgetCachedTokens } from "../../access/credentials.js";
import { secondPersons } from "../../mcp/mcps.js";
import { isSourceStopped } from "../../safety/emergency.js";
import {
  buildManifest,
  exchangeManifestCode,
  manifestFormAction,
  verifyAppCredentials,
  type GitHubAppInfo,
} from "../../connectors/github/setup.js";
import { randomToken, sha256Hex } from "../../crypto/tokens.js";
import {
  classifyObjects,
  createSource,
  deleteSource,
  errorMessage,
  getSource,
  listObjects,
  listSources,
  renameObject,
  syncSource,
} from "../../sources/sources.js";
import { baseUrl, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Datenquellen: anlegen (GitHub App), synchronisieren, Objekte einstufen. Verwalten dürfen Admins,
 * Prüfer dürfen alles lesen.
 */

const nameSchema = z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang.");
const classificationSchema = z.enum(CLASSIFICATIONS as [Classification, ...Classification[]], "Unbekannte Einstufung.");

const ACCESS_LABELS: Record<ActionLevel, string> = {
  read: "Nur lesen",
  draft: "Lesen + Entwürfe",
  execute: "Lesen + Entwürfe + Ausführen",
};
const accessSchema = z.enum(["read", "draft", "execute"], "Unbekannte Einstellung.");

const manifestSchema = z.object({
  name: nameSchema,
  /** Einstellung der Quelle; bestimmt die Rechte, die die App bei GitHub verlangt. ⚡ wird danach freigegeben. */
  accessLevel: z.enum(["read", "draft"]).default("read"),
  /** Organisation bei GitHub (empfohlen). Leer = persönliches Konto. */
  organization: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9-]*$/, "Der Name der Organisation enthält ungültige Zeichen.")
    .optional()
    .transform((value) => value || null),
  /** Name der App bei GitHub; muss dort eindeutig sein. */
  appName: z.string().trim().min(1).max(34, "Der App-Name darf höchstens 34 Zeichen haben.").optional(),
});

const manualSchema = z.object({
  name: nameSchema,
  accessLevel: z.enum(["read", "draft"]).default("read"),
  appId: z.string().trim().regex(/^\d+$/, "Die App-ID ist eine Zahl."),
  privateKey: z.string().trim().includes("PRIVATE KEY", { message: "Bitte den privaten Schlüssel (PEM) einfügen." }),
});

const classifySchema = z.object({
  ids: z.array(z.uuid()).min(1, "Keine Objekte ausgewählt.").max(1000),
  /** "inherit": Unterobjekt übernimmt wieder die Stufe seines Elternobjekts. */
  classification: z.union([classificationSchema, z.literal("inherit")]),
});

const MANIFEST_MINUTES = 60;

export function registerSourceRoutes(app: FastifyInstance, deps: AppDeps): void {
  const sourceDeps = { sql: deps.sql, vault: deps.vault, logger: deps.logger, fetch: deps.fetch };

  /** Aktionskatalog aller Connectors mit Stufen. */
  app.get("/api/admin/catalog", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send({
      connectors: Object.values(CONNECTORS).map((connector) => ({
        kind: connector.kind,
        label: connector.label,
        actions: connector.actions,
        tools: connector.tools.map((tool) => ({ name: tool.name, title: tool.title, actionId: tool.actionId })),
      })),
    });
  });

  app.get("/api/admin/sources", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send({ sources: await listSources(deps.sql) });
  });

  app.get<{ Params: { id: string } }>("/api/admin/sources/:id", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    if (!z.uuid().safeParse(request.params.id).success) return reply.code(404).send({ error: "not_found" });
    const source = await getSource(deps.sql, request.params.id);
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    return reply.send({ source, objects: await listObjects(deps.sql, source.id) });
  });

  app.patch<{ Params: { id: string }; Body: unknown }>("/api/admin/sources/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = z.object({ name: nameSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    await deps.sql.begin(async (tx) => {
      await tx`update sources set name = ${parsed.data.name} where id = ${source.id}`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.renamed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { from: source.name, to: parsed.data.name },
      });
    });
    return reply.send({ source: await getSource(deps.sql, source.id) });
  });

  /** Zuständige Person der Quelle (KONZEPT.md, Abschnitt 17). Sie bekommt dadurch keine Rechte. */
  app.put<{ Params: { id: string }; Body: unknown }>("/api/admin/sources/:id/responsible", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = z.object({ userId: z.uuid().nullable() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: "Bitte eine Person wählen." });
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const user = parsed.data.userId ? await getUser(deps.sql, parsed.data.userId) : null;
    if (parsed.data.userId && !user?.active) return reply.code(400).send({ error: "invalid", message: "Diese Person ist nicht aktiv." });
    if ((source.responsible?.userId ?? null) !== parsed.data.userId) {
      await deps.sql.begin(async (tx) => {
        await tx`update sources set responsible_user_id = ${parsed.data.userId} where id = ${source.id}`;
        await appendAuditTx(tx, {
          category: "admin",
          action: "source.responsible_changed",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "source",
          targetId: source.id,
          details: { source: source.name, from: source.responsible?.label ?? null, to: user ? userLabel(user) : null },
        });
      });
    }
    return reply.send({ source: await getSource(deps.sql, source.id) });
  });

  app.delete<{ Params: { id: string } }>("/api/admin/sources/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    await deps.sql.begin(async (tx) => {
      await deleteSource(tx, source.id);
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.deleted",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { source: source.name, kind: source.kind },
      });
    });
    return reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/api/admin/sources/:id/sync", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    if (await isSourceStopped(deps.sql, source.id)) {
      return reply.code(409).send({ error: "stopped", message: "Die Quelle ist durch Not-Aus gestoppt. Data Town hat keinen Kontakt zu ihr." });
    }
    const result = await syncSource(sourceDeps, source.id, { userId: session.user.id, label: userLabel(session.user) });
    if (result.status === "running") {
      return reply.code(409).send({ error: "running", message: "Die Quelle wird gerade schon synchronisiert." });
    }
    return reply.send({ result, source: await getSource(deps.sql, source.id) });
  });

  /**
   * Einstellung der Quelle (globale Ebene): Nur lesen, Lesen + Entwürfe, Lesen + Entwürfe + Ausführen.
   * Einschränken und ✏️ einschalten geht sofort. ⚡ braucht eine zweite Person; gibt es keine, wird es markiert.
   */
  app.put<{ Params: { id: string }; Body: unknown }>("/api/admin/sources/:id/access", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = z.object({ level: accessSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const level = parsed.data.level;
    const max = connectorFor(source.kind).maxAccessLevel;
    if (max && LEVEL_RANK[level] > LEVEL_RANK[max]) {
      return reply.code(400).send({ error: "invalid", message: `${connectorFor(source.kind).label} geht höchstens bis „${ACCESS_LABELS[max]}“.` });
    }
    const actor = { actorUserId: session.user.id, actorLabel: userLabel(session.user) };
    let pending = false;
    await deps.sql.begin(async (tx) => {
      if (level === "execute" && source.accessLevel !== "execute") {
        const others = await secondPersons(tx, [session.user.id]);
        if (others.admins > 0 || others.pruefer > 0) {
          pending = true;
          await tx`
            update sources set pending_access_level = 'execute', pending_access_requested_by = ${session.user.id},
              pending_access_requested_at = now()
            where id = ${source.id}`;
          await appendAuditTx(tx, {
            category: "admin",
            action: "source.access_requested",
            ...actor,
            targetType: "source",
            targetId: source.id,
            details: { source: source.name, from: source.accessLevel, to: level },
          });
          if (await waitsForReviewer(tx, [session.user.id])) {
            await notifyReviewers(tx, deps.config.PUBLIC_URL, {
              kind: "waiting",
              occasion: "source.access_requested",
              text: `${userLabel(session.user)} möchte für die Quelle „${source.name}“ das Ausführen (⚡) freischalten. Das wartet auf Ihre Freigabe.`,
              path: `/?quelle=${source.id}`,
            });
          }
          return;
        }
      }
      const withoutSecondPerson = level === "execute" && source.accessLevel !== "execute";
      await tx`
        update sources set access_level = ${level}, pending_access_level = null, pending_access_requested_by = null,
          pending_access_requested_at = null,
          access_without_second_person = ${level === "execute" ? withoutSecondPerson || source.accessWithoutSecondPerson : false}
        where id = ${source.id}`;
      if (level !== source.accessLevel) {
        await appendAuditTx(tx, {
          category: "admin",
          action: "source.access_changed",
          ...actor,
          targetType: "source",
          targetId: source.id,
          details: {
            source: source.name,
            from: source.accessLevel,
            to: level,
            ...(withoutSecondPerson ? { withoutSecondPerson: true } : {}),
          },
        });
        if (withoutSecondPerson) {
          await notifyReviewers(tx, deps.config.PUBLIC_URL, {
            kind: "unreviewed",
            occasion: "source.access_changed",
            text: `${userLabel(session.user)} hat für die Quelle „${source.name}“ das Ausführen (⚡) ohne zweite Person freigeschaltet.`,
            path: `/?quelle=${source.id}`,
          });
        }
      }
    });
    // Andere Rechte der App: Tokens neu holen und die Gesundheitsprüfung gleich wiederholen.
    if (!pending && level !== source.accessLevel && LEVEL_RANK[level] !== LEVEL_RANK[source.accessLevel]) {
      forgetCachedTokens(source.id);
      if (!(await isSourceStopped(deps.sql, source.id))) {
        await syncSource(sourceDeps, source.id, { userId: session.user.id, label: userLabel(session.user) }).catch(() => undefined);
      }
    }
    return reply.send({ pending, accessLabel: ACCESS_LABELS[level], source: await getSource(deps.sql, source.id) });
  });

  /** ⚡ für eine Quelle freigeben: ein anderer Admin; gibt es keinen, ein Prüfer. */
  app.post<{ Params: { id: string } }>("/api/admin/sources/:id/access/approve", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin", "pruefer"]);
    if (!session) return;
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source?.pendingAccessLevel) return reply.code(404).send({ error: "not_found", message: "Keine wartende Freigabe." });
    if (source.pendingAccessRequestedBy === session.user.id) {
      return reply.code(403).send({ error: "forbidden", message: "Die Freigabe gibt eine andere Person als die, die sie angefragt hat." });
    }
    if (session.user.role === "pruefer") {
      const others = await secondPersons(deps.sql, source.pendingAccessRequestedBy ? [source.pendingAccessRequestedBy] : []);
      if (others.admins > 0) {
        return reply.code(403).send({ error: "forbidden", message: "Solange es einen weiteren Admin gibt, gibt dieser frei." });
      }
    }
    await deps.sql.begin(async (tx) => {
      await tx`
        update sources set access_level = pending_access_level, pending_access_level = null,
          pending_access_requested_by = null, pending_access_requested_at = null, access_without_second_person = false
        where id = ${source.id}`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.access_approved",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { source: source.name, from: source.accessLevel, to: source.pendingAccessLevel, role: session.user.role },
      });
    });
    forgetCachedTokens(source.id);
    return reply.send({ source: await getSource(deps.sql, source.id) });
  });

  /** Wartende Freigabe verwerfen (jeder Admin). */
  app.post<{ Params: { id: string } }>("/api/admin/sources/:id/access/discard", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source?.pendingAccessLevel) return reply.code(404).send({ error: "not_found", message: "Keine wartende Freigabe." });
    await deps.sql.begin(async (tx) => {
      await tx`
        update sources set pending_access_level = null, pending_access_requested_by = null, pending_access_requested_at = null
        where id = ${source.id}`;
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.access_discarded",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { source: source.name, discarded: source.pendingAccessLevel },
      });
    });
    return reply.send({ source: await getSource(deps.sql, source.id) });
  });

  /** Einstufung eines oder mehrerer Objekte. Jede Änderung steht einzeln im Log. */
  app.post<{ Body: unknown }>("/api/admin/objects/classify", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = classifySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const changed = await deps.sql.begin(async (tx) => {
      const changed = await classifyObjects(tx, { ...parsed.data, userId: session.user.id });
      const names = new Map(
        (await tx<{ id: string; name: string }[]>`select id, name from sources`).map((row) => [row.id, row.name]),
      );
      for (const object of changed) {
        await appendAuditTx(tx, {
          category: "admin",
          action: "object.classified",
          actorUserId: session.user.id,
          actorLabel: userLabel(session.user),
          targetType: "object",
          targetId: object.id,
          details: {
            source: names.get(object.sourceId) ?? null,
            object: object.name,
            from: object.from,
            to: object.to,
            ...(object.inherited ? { inherited: true } : {}),
            ...(object.ownerUserId ? { personal: true } : {}),
          },
        });
      }
      return changed;
    });
    return reply.send({ changed: changed.length });
  });

  /** Bereich benennen, dessen Namen der Anbieter nicht nennt (Miro). */
  app.patch<{ Params: { id: string }; Body: unknown }>("/api/admin/objects/:id", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = z.object({ name: nameSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const [object] = z.uuid().safeParse(request.params.id).success
      ? await deps.sql<{ id: string; sourceId: string; externalId: string; name: string; kind: string; sourceKind: SourceKind; sourceName: string }[]>`
          select o.id, o.source_id as "sourceId", o.external_id as "externalId", o.name, o.kind, s.kind as "sourceKind", s.name as "sourceName"
          from source_objects o join sources s on s.id = o.source_id where o.id = ${request.params.id}`
      : [];
    if (!object) return reply.code(404).send({ error: "not_found", message: "Objekt nicht gefunden." });
    if (!connectorFor(object.sourceKind).namedHere?.includes(object.kind)) {
      return reply.code(400).send({ error: "invalid", message: "Dieses Objekt heißt wie in der Quelle und lässt sich hier nicht umbenennen." });
    }
    const name = nameSegment(parsed.data.name);
    if (name === object.name) return reply.send({ name });
    const renamed = await deps.sql.begin(async (tx) => {
      if (!(await renameObject(tx, object, name))) return false;
      await appendAuditTx(tx, {
        category: "admin",
        action: "object.renamed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "object",
        targetId: object.id,
        details: { source: object.sourceName, from: object.name, to: name },
      });
      return true;
    });
    if (!renamed) return reply.code(409).send({ error: "conflict", message: `„${name}“ gibt es in dieser Quelle schon.` });
    return reply.send({ name });
  });

  // ---- GitHub App einrichten --------------------------------------------------------------------------------------

  /** Schritt 1: Manifest und Zieladresse für das Formular, das die Oberfläche an GitHub schickt. */
  app.post<{ Body: unknown }>("/api/admin/sources/github/manifest", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = manifestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const base = baseUrl(request, deps);
    const state = randomToken(24);
    const sourceId = randomUUID();
    await deps.sql`delete from github_manifest_states where expires_at < now()`;
    await deps.sql`
      insert into github_manifest_states (state_hash, user_id, source_id, source_name, access_level, expires_at)
      values (${sha256Hex(state)}, ${session.user.id}, ${sourceId}, ${parsed.data.name}, ${parsed.data.accessLevel},
        now() + make_interval(mins => ${MANIFEST_MINUTES}))`;
    const appName = parsed.data.appName ?? `data-town ${new URL(base).hostname}`;
    return reply.send({
      action: manifestFormAction(parsed.data.organization, state),
      manifest: JSON.stringify(buildManifest({ baseUrl: base, appName, sourceId, accessLevel: parsed.data.accessLevel })),
    });
  });

  /** Schritt 2: GitHub leitet nach dem Anlegen der App hierher zurück. */
  app.get<{ Querystring: { code?: string; state?: string } }>(
    "/api/sources/github/manifest-callback",
    async (request, reply) => {
      const base = baseUrl(request, deps);
      const fail = (message: string) => reply.redirect(`${base}/admin/quellen?fehler=${encodeURIComponent(message)}`);
      const session = await requireRole(request, reply, deps, ["admin"]);
      if (!session) return;
      const { code, state } = request.query;
      if (!code || !state) return fail("GitHub hat keinen Code übergeben.");
      const [pending] = await deps.sql<{ user_id: string; source_id: string; source_name: string; access_level: ActionLevel }[]>`
        delete from github_manifest_states
        where state_hash = ${sha256Hex(state)} and expires_at > now()
        returning user_id, source_id, source_name, access_level`;
      if (!pending || pending.user_id !== session.user.id) {
        return fail("Die Einrichtung ist abgelaufen oder gehört zu einem anderen Konto. Bitte neu beginnen.");
      }
      let app: GitHubAppInfo & { privateKey: string };
      try {
        app = await exchangeManifestCode(deps.fetch ?? fetch, code);
      } catch (error) {
        return fail(errorMessage(error));
      }
      await createGitHubSource(deps, session.user, pending.source_id, pending.source_name, app, "manifest", pending.access_level);
      return reply.redirect(`${base}/admin/quellen/${pending.source_id}?installieren=1`);
    },
  );

  /** Alternative: Zugangsdaten einer selbst angelegten GitHub App. */
  app.post<{ Body: unknown }>("/api/admin/sources/github", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = manualSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    let info: GitHubAppInfo;
    try {
      info = await verifyAppCredentials(deps.fetch ?? fetch, parsed.data.appId, parsed.data.privateKey);
    } catch (error) {
      return reply.code(400).send({ error: "github", message: errorMessage(error) });
    }
    const id = randomUUID();
    await createGitHubSource(deps, session.user, id, parsed.data.name, { ...info, privateKey: parsed.data.privateKey }, "manual", parsed.data.accessLevel);
    const result = await syncSource(sourceDeps, id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ source: await getSource(deps.sql, id), result });
  });
}

async function createGitHubSource(
  deps: AppDeps,
  user: { id: string; displayName: string | null; email: string },
  id: string,
  name: string,
  app: GitHubAppInfo & { privateKey: string },
  via: "manifest" | "manual",
  accessLevel: ActionLevel = "read",
): Promise<void> {
  await deps.sql.begin(async (tx) => {
    await createSource(tx, deps.vault, {
      id,
      kind: "github",
      name,
      config: { appId: app.appId, slug: app.slug, htmlUrl: app.htmlUrl, owner: app.owner, ownerType: app.ownerType, appName: app.name },
      credentials: { appId: app.appId, privateKey: app.privateKey },
      accessLevel,
    });
    await appendAuditTx(tx, {
      category: "admin",
      action: "source.created",
      actorUserId: user.id,
      actorLabel: userLabel(user),
      targetType: "source",
      targetId: id,
      details: { source: name, kind: "github", app: app.slug, owner: app.owner, via, access: accessLevel },
    });
  });
  deps.logger.info({ sourceId: id, app: app.slug }, "GitHub-Quelle angelegt");
}
