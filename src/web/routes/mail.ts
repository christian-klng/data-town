import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  accountOfUser,
  createSharedAccount,
  getAccount,
  listAccounts,
  loginTaken,
  removeAccount,
  reportAccount,
  setAccountSecret,
  upsertUserAccount,
} from "../../access/accounts.js";
import { forgetCachedTokens } from "../../access/credentials.js";
import { appendAuditTx } from "../../audit/audit.js";
import { getUser, userLabel } from "../../auth/users.js";
import { exchangeConnector } from "../../connectors/exchange/index.js";
import type { ExchangeConfig, ExchangeCredentials } from "../../connectors/exchange/ews.js";
import { imapConnector } from "../../connectors/imap/index.js";
import { probeServer, type ImapConfig, type ImapCredentials } from "../../connectors/imap/client.js";
import { NextcloudDav, type NextcloudConfig } from "../../connectors/nextcloud/dav.js";
import { connectorFor } from "../../connectors/registry.js";
import { AccessError, type ActionLevel, type ConnectorContext, type SourceKind } from "../../connectors/types.js";
import { isSourceStopped } from "../../safety/emergency.js";
import { connectorContext, createSource, errorMessage, getSource, sourceInfo, syncSource, type SourceDeps } from "../../sources/sources.js";
import { currentSession, firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * Mail (IMAP), Exchange und Nextcloud anbinden, Kontozuordnung (KONZEPT.md, Abschnitte 5 und 8).
 * - Admins richten die Quellen ein, ordnen Konten zu, legen gemeinsame Postfächer an und widerrufen App-Passwörter.
 * - Jede Person hinterlegt bei Zugangsart C ihr App-Passwort selbst („Mein Konto“).
 * Jede Änderung steht im Log, Passwörter nie.
 */

export const nameSchema = z.string().trim().min(1, "Bitte einen Namen angeben.").max(100, "Der Name ist zu lang.");
export const hostSchema = z
  .string()
  .trim()
  .min(1, "Bitte den Server angeben.")
  .max(253)
  .regex(/^[A-Za-z0-9.:[\]-]+$/, "Der Server enthält ungültige Zeichen.");
const loginSchema = z.string().trim().min(1, "Bitte den Login angeben.").max(320, "Der Login ist zu lang.");
const secretSchema = z.string().min(1, "Bitte das Passwort angeben.").max(500);

/** Unverschlüsselt nur auf dem eigenen Rechner oder in Testnetzen. */
function isLocalHost(host: string): boolean {
  return /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i.test(host) || /\.(localhost|test)$/i.test(host);
}

const imapSchema = z
  .object({
    name: nameSchema,
    host: hostSchema,
    port: z.number().int().min(1).max(65535),
    security: z.enum(["tls", "starttls", "none"], "Unbekannte Verschlüsselung."),
    mode: z.enum(["master", "app_password"], "Unbekannte Zugangsart."),
    masterUser: z.string().trim().max(320).optional(),
    masterPassword: z.string().max(500).optional(),
    masterLogin: z.enum(["authzid", "separator"]).default("authzid"),
    /** Postfach, mit dem der Master-User beim Einrichten geprüft wird (meist das eigene). */
    testMailbox: z.string().trim().max(320).optional(),
    allowSelfSigned: z.boolean().default(false),
    accessLevel: z.enum(["read", "draft"]).default("read"),
  })
  .refine((value) => value.security !== "none" || isLocalHost(value.host), "Unverschlüsselt geht nur mit einem lokalen Testserver.")
  .refine((value) => value.mode !== "master" || (value.masterUser && value.masterPassword), "Bitte Master-User und Passwort angeben.")
  .refine((value) => value.mode !== "master" || value.testMailbox, "Bitte ein Postfach zum Prüfen angeben.");

/** „mail.firma.de“ oder eine ganze Adresse; der Pfad ist immer der von EWS. */
const exchangeUrlSchema = z
  .string()
  .trim()
  .min(1, "Bitte den Exchange-Server angeben.")
  .max(300)
  .transform((value, ctx) => {
    const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
    const url = URL.canParse(text) ? new URL(text) : null;
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
      ctx.addIssue({ code: "custom", message: "Bitte den Exchange-Server angeben, z.B. mail.firma.de." });
      return z.NEVER;
    }
    if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
      ctx.addIssue({ code: "custom", message: "Ohne https nur mit einem lokalen Testserver." });
      return z.NEVER;
    }
    return new URL("/EWS/Exchange.asmx", url.origin);
  });

const exchangeSchema = z.object({
  name: nameSchema,
  server: exchangeUrlSchema,
  user: z
    .string()
    .trim()
    .min(1, "Bitte das Dienstkonto angeben.")
    .max(320)
    .refine((value) => !value.includes(":"), "Das Dienstkonto darf keinen Doppelpunkt enthalten."),
  password: secretSchema,
  /** Postfach, mit dem das Dienstkonto beim Einrichten geprüft wird (meist das eigene). */
  testMailbox: z.string().trim().min(1, "Bitte ein Postfach zum Prüfen angeben.").max(320),
});

const nextcloudSchema = z.object({
  name: nameSchema,
  url: z
    .string()
    .trim()
    .url("Bitte die Adresse der Nextcloud angeben, z.B. https://cloud.firma.de.")
    .refine((value) => /^https?:\/\//.test(value), "Die Adresse beginnt mit https://.")
    .refine((value) => value.startsWith("https://") || isLocalHost(new URL(value).hostname), "Ohne https nur mit einem lokalen Testserver."),
  user: z.string().trim().min(1, "Bitte den technischen Nutzer angeben.").max(200),
  appPassword: secretSchema,
  accessLevel: z.enum(["read", "draft"]).default("read"),
});

/** Kontext für einen Connector, bevor es die Quelle gibt (Prüfen beim Einrichten). */
function draftContext(deps: SourceDeps, kind: SourceKind, config: object, credentials: unknown, accessLevel: ActionLevel): ConnectorContext {
  return {
    source: { id: randomUUID(), kind, name: "neu", config: config as Record<string, unknown>, accessLevel },
    credentials: {
      get: async <T>() => credentials as T,
      cached: async (_key, fetcher) => (await fetcher()).value,
    },
    accounts: { list: async () => [], secret: async () => null, report: async () => undefined },
    fetch: deps.fetch ?? fetch,
    logger: deps.logger,
  };
}

async function contextFor(deps: SourceDeps, sourceId: string): Promise<ConnectorContext | null> {
  const info = await sourceInfo(deps.sql, sourceId);
  return info ? connectorContext(deps, info) : null;
}

export function registerMailRoutes(app: FastifyInstance, deps: AppDeps): void {
  const sourceDeps: SourceDeps = { sql: deps.sql, vault: deps.vault, logger: deps.logger, fetch: deps.fetch };
  const resync = async (sourceId: string, actor: { userId: string | null; label: string }) => {
    if (await isSourceStopped(deps.sql, sourceId)) return null;
    return syncSource(sourceDeps, sourceId, actor).catch((error: unknown) => {
      deps.logger.warn({ err: error, sourceId }, "Synchronisierung nach Änderung fehlgeschlagen");
      return null;
    });
  };

  // ---- Einrichten --------------------------------------------------------------------------------------------------

  app.post<{ Body: unknown }>("/api/admin/sources/imap", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = imapSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const config: ImapConfig = {
      host: input.host,
      port: input.port,
      security: input.security,
      mode: input.mode,
      ...(input.mode === "master" ? { masterLogin: input.masterLogin } : {}),
      allowSelfSigned: input.allowSelfSigned,
    };
    const credentials: ImapCredentials = input.mode === "master" ? { masterUser: input.masterUser, masterPassword: input.masterPassword } : {};

    const probe = await probeServer(config);
    if (!probe.reachable) return reply.code(400).send({ error: "unreachable", message: `Der Mailserver antwortet nicht: ${probe.error ?? "unbekannter Fehler"}` });
    if (probe.certificate && !probe.certificate.authorized && !input.allowSelfSigned) {
      return reply.code(400).send({ error: "certificate", message: `Das Zertifikat ist nicht vertrauenswürdig (${probe.certificate.authorizationError ?? "unbekannt"}).` });
    }
    if (input.mode === "master") {
      try {
        await imapConnector.verifyAccount!(draftContext(sourceDeps, "imap", config, credentials, input.accessLevel), input.testMailbox!, null);
      } catch (error) {
        return reply.code(400).send({ error: "access", message: errorMessage(error) });
      }
    }

    const id = randomUUID();
    await deps.sql.begin(async (tx) => {
      await createSource(tx, deps.vault, { id, kind: "imap", name: input.name, config: config as unknown as Record<string, unknown>, credentials, accessLevel: input.accessLevel });
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.created",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: id,
        details: { source: input.name, kind: "imap", host: input.host, port: input.port, security: input.security, mode: input.mode, access: input.accessLevel },
      });
    });
    const result = await syncSource(sourceDeps, id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ source: await getSource(deps.sql, id), result });
  });

  app.post<{ Body: unknown }>("/api/admin/sources/exchange", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = exchangeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const config: ExchangeConfig = { url: input.server.href, host: input.server.host, user: input.user, mode: "master" };
    const credentials: ExchangeCredentials = { password: input.password };
    try {
      await exchangeConnector.verifyAccount!(draftContext(sourceDeps, "exchange", config, credentials, "read"), input.testMailbox, null);
    } catch (error) {
      return reply.code(400).send({ error: "access", message: errorMessage(error) });
    }
    const id = randomUUID();
    await deps.sql.begin(async (tx) => {
      await createSource(tx, deps.vault, { id, kind: "exchange", name: input.name, config: config as unknown as Record<string, unknown>, credentials, accessLevel: "read" });
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.created",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: id,
        details: { source: input.name, kind: "exchange", url: config.url, user: config.user, access: "read" },
      });
    });
    const result = await syncSource(sourceDeps, id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ source: await getSource(deps.sql, id), result });
  });

  app.post<{ Body: unknown }>("/api/admin/sources/nextcloud", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = nextcloudSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const config: NextcloudConfig = { url: input.url.replace(/\/+$/, ""), user: input.user };
    const credentials = { appPassword: input.appPassword };
    try {
      const dav = new NextcloudDav(draftContext(sourceDeps, "nextcloud", config, credentials, input.accessLevel));
      await dav.status();
      await dav.currentUser();
      await dav.list("");
    } catch (error) {
      return reply.code(400).send({ error: "access", message: errorMessage(error) });
    }
    const id = randomUUID();
    await deps.sql.begin(async (tx) => {
      await createSource(tx, deps.vault, { id, kind: "nextcloud", name: input.name, config: config as unknown as Record<string, unknown>, credentials, accessLevel: input.accessLevel });
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.created",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: id,
        details: { source: input.name, kind: "nextcloud", url: config.url, user: config.user, access: input.accessLevel },
      });
    });
    const result = await syncSource(sourceDeps, id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ source: await getSource(deps.sql, id), result });
  });

  // ---- Kontozuordnung (Admin) -------------------------------------------------------------------------------------

  const accountSource = async (id: string) => {
    if (!z.uuid().safeParse(id).success) return null;
    const source = await getSource(deps.sql, id);
    return source && connectorFor(source.kind).verifyAccount ? source : null;
  };

  app.get<{ Params: { id: string } }>("/api/admin/sources/:id/accounts", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    const source = await accountSource(request.params.id);
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }) });
  });

  /** Login einer Person setzen oder ändern (abweichend von der E-Mail-Adresse). */
  app.put<{ Params: { id: string; userId: string }; Body: unknown }>("/api/admin/sources/:id/accounts/user/:userId", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = await accountSource(request.params.id);
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const target = z.uuid().safeParse(request.params.userId).success ? await getUser(deps.sql, request.params.userId) : null;
    if (!target) return reply.code(404).send({ error: "not_found", message: "Person nicht gefunden." });
    const parsed = z.object({ login: loginSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const login = parsed.data.login;
    const existing = await accountOfUser(deps.sql, source.id, target.id);
    if (await loginTaken(deps.sql, source.id, login, existing?.id)) {
      return reply.code(409).send({ error: "taken", message: `Das Postfach ${login} ist schon zugeordnet.` });
    }
    const mode = (source.config as { mode?: string }).mode;
    // Beim Master-User wird das Postfach gleich geprüft. Bei C prüft es die Person mit ihrem App-Passwort.
    if (mode === "master") {
      const ctx = await contextFor(sourceDeps, source.id);
      try {
        await connectorFor(source.kind).verifyAccount!(ctx!, login, null);
      } catch (error) {
        return reply.code(400).send({ error: "access", message: errorMessage(error) });
      }
    }
    await deps.sql.begin(async (tx) => {
      const result = await upsertUserAccount(tx, { sourceId: source.id, userId: target.id, login, origin: "manual", createdBy: session.user.id });
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.linked",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: target.id,
        details: {
          source: source.name,
          user: userLabel(target),
          login,
          origin: "manual",
          ...(result.previousLogin && result.previousState === "active" ? { from: result.previousLogin } : {}),
        },
      });
    });
    const sync = await resync(source.id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }), sync });
  });

  /** Zuordnung einer Person entfernen. Sie entsteht danach nicht automatisch neu. */
  app.delete<{ Params: { id: string; userId: string } }>("/api/admin/sources/:id/accounts/user/:userId", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = await accountSource(request.params.id);
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const account = z.uuid().safeParse(request.params.userId).success ? await accountOfUser(deps.sql, source.id, request.params.userId) : null;
    if (!account || account.state !== "active") return reply.code(404).send({ error: "not_found", message: "Keine Zuordnung." });
    await deps.sql.begin(async (tx) => {
      await removeAccount(tx, account);
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: account.userId,
        details: { source: source.name, user: account.userLabel, login: account.login },
      });
    });
    const sync = await resync(source.id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }), sync });
  });

  /** Gemeinsames Postfach anlegen (info@, rechnung@). Bei C mit Passwort. */
  app.post<{ Params: { id: string }; Body: unknown }>("/api/admin/sources/:id/accounts/shared", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = await accountSource(request.params.id);
    if (!source) return reply.code(404).send({ error: "not_found", message: "Quelle nicht gefunden." });
    const mode = (source.config as { mode?: string }).mode;
    const parsed = z.object({ login: loginSchema, password: secretSchema.optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const { login } = parsed.data;
    const secret = mode === "app_password" ? (parsed.data.password ?? null) : null;
    if (mode === "app_password" && !secret) return reply.code(400).send({ error: "invalid", message: "Bitte das Passwort des gemeinsamen Postfachs angeben." });
    if (await loginTaken(deps.sql, source.id, login)) return reply.code(409).send({ error: "taken", message: `Das Postfach ${login} ist schon zugeordnet.` });
    const ctx = await contextFor(sourceDeps, source.id);
    try {
      await connectorFor(source.kind).verifyAccount!(ctx!, login, secret);
    } catch (error) {
      return reply.code(400).send({ error: "access", message: errorMessage(error) });
    }
    await deps.sql.begin(async (tx) => {
      const id = await createSharedAccount(tx, deps.vault, { sourceId: source.id, login, secret, createdBy: session.user.id });
      await reportAccount(tx, id, "ok", null);
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.shared_added",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { source: source.name, login },
      });
    });
    const sync = await resync(source.id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }), sync });
  });

  /** Gemeinsames Postfach entfernen. Seine Objekte gelten danach als verschwunden. */
  app.delete<{ Params: { id: string; accountId: string } }>("/api/admin/sources/:id/accounts/shared/:accountId", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = await accountSource(request.params.id);
    const account = z.uuid().safeParse(request.params.accountId).success ? await getAccount(deps.sql, request.params.accountId) : null;
    if (!source || !account || account.sourceId !== source.id || account.userId) return reply.code(404).send({ error: "not_found", message: "Postfach nicht gefunden." });
    await deps.sql.begin(async (tx) => {
      await removeAccount(tx, account);
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.shared_removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: source.id,
        details: { source: source.name, login: account.login },
      });
    });
    const sync = await resync(source.id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }), sync });
  });

  /** App-Passwort einer Person widerrufen (Zugangsart C). */
  app.post<{ Params: { id: string; accountId: string } }>("/api/admin/sources/:id/accounts/:accountId/revoke-secret", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const source = await accountSource(request.params.id);
    const account = z.uuid().safeParse(request.params.accountId).success ? await getAccount(deps.sql, request.params.accountId) : null;
    if (!source || !account || account.sourceId !== source.id || !account.hasSecret) {
      return reply.code(404).send({ error: "not_found", message: "Kein Passwort hinterlegt." });
    }
    await deps.sql.begin(async (tx) => {
      await setAccountSecret(tx, deps.vault, account.id, null);
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.secret_revoked",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: account.userId ? "user" : "source",
        targetId: account.userId ?? source.id,
        details: { source: source.name, login: account.login, ...(account.userLabel ? { user: account.userLabel } : {}) },
      });
    });
    forgetCachedTokens(source.id);
    return reply.send({ accounts: await listAccounts(deps.sql, { sourceId: source.id, includeRemoved: true }) });
  });

  // ---- Mein Konto: eigenes Postfach (Zugangsart C) ------------------------------------------------------------------

  app.get("/api/my/accounts", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const sources = await deps.sql<{ id: string; name: string; config: { mode?: string; host?: string } }[]>`
      select id, name, config from sources where kind in ('imap', 'exchange') order by lower(name)`;
    const accounts = await listAccounts(deps.sql, { userId: session.user.id, includeRemoved: true });
    return reply.send({
      accounts: sources.map((source) => {
        const account = accounts.find((candidate) => candidate.sourceId === source.id);
        return {
          sourceId: source.id,
          sourceName: source.name,
          host: source.config.host ?? null,
          mode: source.config.mode ?? "master",
          login: account?.state === "active" ? account.login : null,
          removed: account?.state === "removed",
          suggestedLogin: account?.state === "active" ? account.login : session.user.email,
          origin: account?.origin ?? null,
          hasSecret: account?.hasSecret ?? false,
          checkStatus: account?.checkStatus ?? "unknown",
          secretSetAt: account?.secretSetAt ?? null,
        };
      }),
    });
  });

  /**
   * App-Passwort hinterlegen. Login ist die zugeordnete Adresse, sonst die eigene E-Mail-Adresse (automatische
   * Zuordnung über die E-Mail-Adresse, geprüft mit einer echten Anmeldung).
   */
  app.put<{ Params: { sourceId: string }; Body: unknown }>("/api/my/accounts/:sourceId", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const source = await accountSource(request.params.sourceId);
    if (!source || (source.config as { mode?: string }).mode !== "app_password") {
      return reply.code(404).send({ error: "not_found", message: "Für diese Quelle gibt es keine App-Passwörter." });
    }
    const parsed = z.object({ password: secretSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const existing = await accountOfUser(deps.sql, source.id, session.user.id);
    if (existing?.state === "removed") {
      return reply.code(403).send({ error: "removed", message: "Ein Admin hat die Zuordnung Ihres Postfachs entfernt. Bitte an einen Admin wenden." });
    }
    const login = existing?.login ?? session.user.email;
    if (!existing && (await loginTaken(deps.sql, source.id, login))) {
      return reply.code(409).send({ error: "taken", message: `Das Postfach ${login} ist schon zugeordnet. Bitte an einen Admin wenden.` });
    }
    const ctx = await contextFor(sourceDeps, source.id);
    try {
      await connectorFor(source.kind).verifyAccount!(ctx!, login, parsed.data.password);
    } catch (error) {
      const message = error instanceof AccessError ? error.message : `Der Mailserver ist nicht erreichbar: ${errorMessage(error)}`;
      return reply.code(400).send({ error: "access", message });
    }
    await deps.sql.begin(async (tx) => {
      const { id } = existing ? { id: existing.id } : await upsertUserAccount(tx, { sourceId: source.id, userId: session.user.id, login, origin: "auto", createdBy: session.user.id });
      await setAccountSecret(tx, deps.vault, id, parsed.data.password);
      await appendAuditTx(tx, {
        category: "admin",
        action: existing ? "account.secret_set" : "account.linked",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: session.user.id,
        details: { source: source.name, login, ...(existing ? {} : { origin: "auto", secret: true }) },
      });
    });
    const sync = await resync(source.id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ ok: true, login, sync: sync ? { status: sync.status } : null });
  });

  app.delete<{ Params: { sourceId: string } }>("/api/my/accounts/:sourceId/secret", async (request, reply) => {
    const session = await currentSession(request, deps);
    if (!session) return reply.code(401).send({ error: "not_authenticated", message: "Bitte anmelden." });
    const source = await accountSource(request.params.sourceId);
    const account = source ? await accountOfUser(deps.sql, source.id, session.user.id) : null;
    if (!source || !account?.hasSecret) return reply.code(404).send({ error: "not_found", message: "Kein Passwort hinterlegt." });
    await deps.sql.begin(async (tx) => {
      await setAccountSecret(tx, deps.vault, account.id, null);
      await appendAuditTx(tx, {
        category: "admin",
        action: "account.secret_removed",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "user",
        targetId: session.user.id,
        details: { source: source.name, login: account.login },
      });
    });
    return reply.send({ ok: true });
  });
}
