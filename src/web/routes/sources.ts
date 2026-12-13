import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { CONNECTORS } from "../../connectors/registry.js";
import { CLASSIFICATIONS, type Classification } from "../../connectors/types.js";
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
  syncSource,
} from "../../sources/sources.js";
import { baseUrl, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Datenquellen: anlegen (GitHub App), synchronisieren, Objekte einstufen. Verwalten dürfen Admins,
 * Prüfer dürfen alles lesen.
 */

const nameSchema = z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang.");
const classificationSchema = z.enum(CLASSIFICATIONS as [Classification, ...Classification[]], "Unbekannte Einstufung.");

const manifestSchema = z.object({
  name: nameSchema,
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
  appId: z.string().trim().regex(/^\d+$/, "Die App-ID ist eine Zahl."),
  privateKey: z.string().trim().includes("PRIVATE KEY", { message: "Bitte den privaten Schlüssel (PEM) einfügen." }),
});

const classifySchema = z.object({
  ids: z.array(z.uuid()).min(1, "Keine Objekte ausgewählt.").max(1000),
  classification: classificationSchema,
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
        depth: connector.depth,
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
    const result = await syncSource(sourceDeps, source.id, { userId: session.user.id, label: userLabel(session.user) });
    if (result.status === "running") {
      return reply.code(409).send({ error: "running", message: "Die Quelle wird gerade schon synchronisiert." });
    }
    return reply.send({ result, source: await getSource(deps.sql, source.id) });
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
          details: { source: names.get(object.sourceId) ?? null, object: object.name, from: object.from, to: parsed.data.classification },
        });
      }
      return changed;
    });
    return reply.send({ changed: changed.length });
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
      insert into github_manifest_states (state_hash, user_id, source_id, source_name, expires_at)
      values (${sha256Hex(state)}, ${session.user.id}, ${sourceId}, ${parsed.data.name},
        now() + make_interval(mins => ${MANIFEST_MINUTES}))`;
    const appName = parsed.data.appName ?? `data-town ${new URL(base).hostname}`;
    return reply.send({
      action: manifestFormAction(parsed.data.organization, state),
      manifest: JSON.stringify(buildManifest({ baseUrl: base, appName, sourceId })),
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
      const [pending] = await deps.sql<{ user_id: string; source_id: string; source_name: string }[]>`
        delete from github_manifest_states
        where state_hash = ${sha256Hex(state)} and expires_at > now()
        returning user_id, source_id, source_name`;
      if (!pending || pending.user_id !== session.user.id) {
        return fail("Die Einrichtung ist abgelaufen oder gehört zu einem anderen Konto. Bitte neu beginnen.");
      }
      let app: GitHubAppInfo & { privateKey: string };
      try {
        app = await exchangeManifestCode(deps.fetch ?? fetch, code);
      } catch (error) {
        return fail(errorMessage(error));
      }
      await createGitHubSource(deps, session.user, pending.source_id, pending.source_name, app, "manifest");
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
    await createGitHubSource(deps, session.user, id, parsed.data.name, { ...info, privateKey: parsed.data.privateKey }, "manual");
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
): Promise<void> {
  await deps.sql.begin(async (tx) => {
    await createSource(tx, deps.vault, {
      id,
      kind: "github",
      name,
      config: { appId: app.appId, slug: app.slug, htmlUrl: app.htmlUrl, owner: app.owner, appName: app.name },
      credentials: { appId: app.appId, privateKey: app.privateKey },
    });
    await appendAuditTx(tx, {
      category: "admin",
      action: "source.created",
      actorUserId: user.id,
      actorLabel: userLabel(user),
      targetType: "source",
      targetId: id,
      details: { source: name, kind: "github", app: app.slug, owner: app.owner, via },
    });
  });
  deps.logger.info({ sourceId: id, app: app.slug }, "GitHub-Quelle angelegt");
}
