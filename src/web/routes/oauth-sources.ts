import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { encryptCredentials, forgetCachedTokens } from "../../access/credentials.js";
import { authorizeUrl, exchangeCode, pkcePair, scopesFor, type OAuthCredentials } from "../../access/oauth.js";
import { appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { CONNECTORS, connectorFor } from "../../connectors/registry.js";
import type { ActionLevel, SourceKind } from "../../connectors/types.js";
import { randomToken, sha256Hex } from "../../crypto/tokens.js";
import { createSource, errorMessage, getSource, syncSource } from "../../sources/sources.js";
import { baseUrl, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Quellen mit OAuth anbinden und neu verbinden (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“):
 * 1. Der Admin trägt Client-ID und Secret seiner eigenen OAuth-App ein, data-town leitet zur Anmeldeseite des Anbieters.
 * 2. Der Anbieter leitet zurück auf `/api/sources/oauth/callback`, data-town tauscht den Code gegen Tokens, legt die
 *    Quelle an (oder ersetzt beim Neu-Verbinden die Tokens) und synchronisiert.
 * Client-Secret und Tokens liegen nur im Tresor und stehen nie im Log.
 */

const STATE_MINUTES = 30;
export const OAUTH_CALLBACK_PATH = "/api/sources/oauth/callback";

const oauthKinds = Object.values(CONNECTORS)
  .filter((connector) => connector.oauth)
  .map((connector) => connector.kind);

const startSchema = z.object({
  name: z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang."),
  clientId: z.string().trim().min(1, "Bitte die Client-ID angeben.").max(500),
  clientSecret: z.string().trim().min(1, "Bitte das Client-Secret angeben.").max(1000),
  /** Nur Microsoft: Verzeichnis (Tenant-ID oder Domain), sonst „organizations“. */
  tenant: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9.-]*$/, "Die Tenant-ID enthält ungültige Zeichen.")
    .optional()
    .transform((value) => value || undefined),
});

interface PendingSecrets {
  clientId: string;
  clientSecret: string;
  verifier?: string;
  scopes?: string[];
}

export function registerOAuthSourceRoutes(app: FastifyInstance, deps: AppDeps): void {
  const sourceDeps = { sql: deps.sql, vault: deps.vault, logger: deps.logger, fetch: deps.fetch };
  const redirectUri = (request: Parameters<typeof baseUrl>[0]) => `${baseUrl(request, deps)}${OAUTH_CALLBACK_PATH}`;

  /** Pending anlegen und die Adresse der Anmeldeseite liefern. */
  const begin = async (
    userId: string,
    input: { sourceId: string; kind: SourceKind; name: string; config: Record<string, unknown>; secrets: PendingSecrets; accessLevel: ActionLevel; reconnect: boolean },
    redirect: string,
  ): Promise<string> => {
    const provider = connectorFor(input.kind).oauth!;
    const state = randomToken(24);
    const pkce = provider.pkce ? pkcePair() : null;
    const scopes = scopesFor(provider, input.accessLevel);
    await deps.sql`delete from oauth_source_states where expires_at < now()`;
    await deps.sql`
      insert into oauth_source_states (state_hash, user_id, source_id, kind, source_name, config, secrets_enc, reconnect, expires_at)
      values (${sha256Hex(state)}, ${userId}, ${input.sourceId}, ${input.kind}, ${input.name}, ${deps.sql.json(input.config as never)},
        ${encryptCredentials(deps.vault, { ...input.secrets, scopes, ...(pkce ? { verifier: pkce.verifier } : {}) })}, ${input.reconnect},
        now() + make_interval(mins => ${STATE_MINUTES}))`;
    return authorizeUrl(provider, input.config, { clientId: input.secrets.clientId, redirectUri: redirect, state, scopes, codeChallenge: pkce?.challenge });
  };

  /** Rückleitungs-Adresse, die der Admin in seiner OAuth-App beim Anbieter einträgt. */
  app.get("/api/admin/sources/oauth", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send({ redirectUri: redirectUri(request) });
  });

  app.post<{ Params: { kind: string }; Body: unknown }>("/api/admin/sources/oauth/:kind/start", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const kind = request.params.kind as SourceKind;
    if (!oauthKinds.includes(kind)) return reply.code(404).send({ error: "not_found", message: "Unbekannte Quelle." });
    const parsed = startSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const { name, clientId, clientSecret, tenant } = parsed.data;
    const config = kind === "teams" ? { tenant: tenant ?? "organizations" } : {};
    const url = await begin(
      session.user.id,
      { sourceId: randomUUID(), kind, name, config, secrets: { clientId, clientSecret }, accessLevel: "read", reconnect: false },
      redirectUri(request),
    );
    return reply.send({ url });
  });

  /** „Neu verbinden“: dieselbe OAuth-App, neue Anmeldung, z.B. nach einem widerrufenen Zugang. */
  app.post<{ Params: { id: string } }>("/api/admin/sources/:id/reconnect", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = z.uuid().safeParse(request.params.id).success ? await getSource(deps.sql, request.params.id) : null;
    if (!source || !connectorFor(source.kind).oauth) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const [row] = await deps.sql<{ credentials_enc: string }[]>`select credentials_enc from sources where id = ${source.id}`;
    const stored = JSON.parse(deps.vault.decrypt(row!.credentials_enc)) as OAuthCredentials;
    const url = await begin(
      session.user.id,
      {
        sourceId: source.id,
        kind: source.kind,
        name: source.name,
        config: source.config,
        secrets: { clientId: stored.clientId, clientSecret: stored.clientSecret },
        accessLevel: source.accessLevel,
        reconnect: true,
      },
      redirectUri(request),
    );
    return reply.send({ url });
  });

  /** Rückleitung vom Anbieter. */
  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    OAUTH_CALLBACK_PATH,
    async (request, reply) => {
      const base = baseUrl(request, deps);
      const fail = (message: string) => reply.redirect(`${base}/admin/quellen?fehler=${encodeURIComponent(message)}`);
      const session = await requireRole(request, reply, deps, ["admin"]);
      if (!session) return;
      const { code, state, error, error_description: description } = request.query;
      if (!state) return fail("Der Anbieter hat keine Anmeldung zurückgemeldet.");
      const [pending] = await deps.sql<
        { user_id: string; source_id: string; kind: SourceKind; source_name: string; config: Record<string, unknown>; secrets_enc: string; reconnect: boolean }[]
      >`
        delete from oauth_source_states where state_hash = ${sha256Hex(state)} and expires_at > now()
        returning user_id, source_id, kind, source_name, config, secrets_enc, reconnect`;
      if (!pending || pending.user_id !== session.user.id) {
        return fail("Die Anmeldung ist abgelaufen oder gehört zu einem anderen Konto. Bitte neu beginnen.");
      }
      if (error || !code) return fail(`Die Anmeldung wurde nicht abgeschlossen${error ? ` (${description ?? error})` : ""}.`);
      const connector = connectorFor(pending.kind);
      const provider = connector.oauth!;
      const secrets = JSON.parse(deps.vault.decrypt(pending.secrets_enc)) as PendingSecrets;
      const fetcher = deps.fetch ?? fetch;
      let credentials: OAuthCredentials;
      let account: Record<string, unknown>;
      try {
        const exchanged = await exchangeCode(fetcher, provider, pending.config, {
          clientId: secrets.clientId,
          clientSecret: secrets.clientSecret,
          code,
          redirectUri: redirectUri(request),
          codeVerifier: secrets.verifier,
        });
        credentials = { ...exchanged.credentials, ...(secrets.scopes?.length ? { scopes: secrets.scopes } : {}) };
        account = await provider.describe(fetcher, credentials.accessToken, exchanged.token);
      } catch (err) {
        return fail(errorMessage(err));
      }
      const config = { ...pending.config, ...account };
      const actor = { id: session.user.id, label: userLabel(session.user) };

      if (pending.reconnect) {
        const source = await getSource(deps.sql, pending.source_id);
        if (!source) return fail("Die Quelle gibt es nicht mehr.");
        await deps.sql.begin(async (tx) => {
          // Ergänzen statt ersetzen: Inzwischen vergebene Namen (objectNames) bleiben.
          await tx`
            update sources set credentials_enc = ${encryptCredentials(deps.vault, credentials)}, config = config || ${tx.json(account as never)}
            where id = ${source.id}`;
          await appendAuditTx(tx, {
            category: "admin",
            action: "source.reconnected",
            actorUserId: actor.id,
            actorLabel: actor.label,
            targetType: "source",
            targetId: source.id,
            details: { source: source.name, kind: source.kind, account: account.account },
          });
        });
        forgetCachedTokens(source.id);
      } else {
        await deps.sql.begin(async (tx) => {
          await createSource(tx, deps.vault, { id: pending.source_id, kind: pending.kind, name: pending.source_name, config, credentials, accessLevel: "read" });
          await appendAuditTx(tx, {
            category: "admin",
            action: "source.created",
            actorUserId: actor.id,
            actorLabel: actor.label,
            targetType: "source",
            targetId: pending.source_id,
            details: { source: pending.source_name, kind: pending.kind, account: account.account, access: "read" },
          });
        });
      }
      await syncSource(sourceDeps, pending.source_id, { userId: actor.id, label: actor.label }).catch((err: unknown) => {
        deps.logger.warn({ err, sourceId: pending.source_id }, "Synchronisierung nach der Anmeldung fehlgeschlagen");
      });
      return reply.redirect(`${base}/admin/quellen/${pending.source_id}`);
    },
  );
}
