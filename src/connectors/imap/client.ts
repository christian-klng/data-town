import net from "node:net";
import tls from "node:tls";
import { ImapFlow, type ImapFlowOptions } from "imapflow";
import { AccessError, UserFacingError, type ConnectorContext, type SourceAccount } from "../types.js";

/**
 * Verbindung zum Mailserver (IMAP) für genau ein Postfach. Zugangsarten (KONZEPT.md, Abschnitt 5 und 8):
 * - A „master“: zentraler Master-User. Anmeldung per AUTHENTICATE PLAIN mit dem Postfach als authzid (RFC 4616)
 *   oder in der Dovecot-Form „postfach*master“.
 * - C „app_password“: App-Passwort pro Person bzw. Passwort des gemeinsamen Postfachs, aus der Kontozuordnung.
 * IMAP kann nicht senden. Dafür wäre SMTP nötig, das data-town in M4 nicht anspricht.
 */

export type ImapSecurity = "tls" | "starttls" | "none";
export type ImapMode = "master" | "app_password";
export type MasterLogin = "authzid" | "separator";

/** Nicht geheime Einstellungen der Quelle (sources.config). */
export interface ImapConfig {
  host: string;
  port: number;
  security: ImapSecurity;
  mode: ImapMode;
  masterLogin?: MasterLogin;
  /** Selbst signiertes Zertifikat zulassen (Testumgebung). Der Zustand zeigt es als Hinweis. */
  allowSelfSigned?: boolean;
}

/** Zugangsdaten im Tresor. Bei C liegen die Passwörter an den Konten, nicht hier. */
export interface ImapCredentials {
  masterUser?: string;
  masterPassword?: string;
}

export function imapConfig(ctx: Pick<ConnectorContext, "source">): ImapConfig {
  return ctx.source.config as unknown as ImapConfig;
}

/** Fehler „Zugang abgelehnt“ von imapflow erkennen. */
export function isAuthFailure(error: unknown): boolean {
  const value = error as { authenticationFailed?: boolean; name?: string; message?: string } | null;
  return Boolean(value?.authenticationFailed || value?.name === "AuthenticationFailure" || /authenticat/i.test(value?.message ?? ""));
}

function baseOptions(config: ImapConfig): ImapFlowOptions {
  return {
    host: config.host,
    port: config.port,
    secure: config.security === "tls",
    // STARTTLS ist Pflicht, wenn gewählt: kein stilles Zurückfallen auf unverschlüsselt.
    doSTARTTLS: config.security === "starttls" ? true : config.security === "none" ? false : undefined,
    tls: { rejectUnauthorized: !config.allowSelfSigned },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    clientInfo: { name: "data-town" },
  } as ImapFlowOptions;
}

/** Anmeldedaten für ein Postfach je nach Zugangsart. */
export async function authFor(
  ctx: Pick<ConnectorContext, "source" | "credentials" | "accounts">,
  login: string,
  secret?: string | null,
): Promise<ImapFlowOptions["auth"]> {
  const config = imapConfig(ctx);
  if (config.mode === "master") {
    const credentials = await ctx.credentials.get<ImapCredentials>();
    if (!credentials.masterUser || !credentials.masterPassword) throw new AccessError("Master-User ist nicht hinterlegt.");
    if (config.masterLogin === "separator") {
      return { user: `${login}*${credentials.masterUser}`, pass: credentials.masterPassword, loginMethod: "LOGIN" };
    }
    return { user: credentials.masterUser, pass: credentials.masterPassword, authzid: login, loginMethod: "AUTH=PLAIN" };
  }
  if (!secret) throw new UserFacingError(`Für das Postfach ${login} ist kein App-Passwort hinterlegt.`);
  return { user: login, pass: secret };
}

/** Stellt die Verbindung her und meldet an. Der Aufrufer muss `logout` aufrufen (siehe withClient). */
export async function openClient(
  ctx: Pick<ConnectorContext, "source" | "credentials" | "accounts">,
  login: string,
  secret?: string | null,
): Promise<ImapFlow> {
  const client = new ImapFlow({ ...baseOptions(imapConfig(ctx)), auth: await authFor(ctx, login, secret) });
  // Fehler nach dem Verbinden (z.B. abgebrochene Verbindung) nicht als unbehandelt durchschlagen lassen.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

export async function closeClient(client: ImapFlow): Promise<void> {
  try {
    await client.logout();
  } catch {
    client.close();
  }
}

/** Das Konto zu einem Postfach-Login aus der Kontozuordnung. */
export async function accountFor(ctx: Pick<ConnectorContext, "accounts">, login: string): Promise<SourceAccount> {
  const account = (await ctx.accounts.list()).find((candidate) => candidate.login.toLowerCase() === login.toLowerCase());
  if (!account) throw new UserFacingError(`Das Postfach ${login} ist nicht mehr zugeordnet.`);
  return account;
}

/**
 * Führt `fn` mit einer angemeldeten Verbindung zum Postfach aus. Bei C mit dem Passwort aus der Kontozuordnung;
 * ein abgelehntes Passwort wird am Konto vermerkt und betrifft nur dieses Postfach.
 */
export async function withMailbox<T>(ctx: ConnectorContext, login: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const config = imapConfig(ctx);
  const account = await accountFor(ctx, login);
  const secret = config.mode === "app_password" ? await ctx.accounts.secret(account.id) : null;
  if (config.mode === "app_password" && !secret) {
    await ctx.accounts.report(account.id, "missing", null);
    throw new UserFacingError(`Für das Postfach ${login} ist kein App-Passwort hinterlegt. Die Person kann es unter „Mein Konto“ eintragen.`);
  }
  let client: ImapFlow;
  try {
    client = await openClient(ctx, login, secret);
  } catch (error) {
    if (isAuthFailure(error)) {
      if (config.mode === "app_password") {
        await ctx.accounts.report(account.id, "invalid", "Anmeldung abgelehnt");
        throw new UserFacingError(`Das App-Passwort für ${login} wurde abgelehnt. Die Person kann es unter „Mein Konto“ neu eintragen.`);
      }
      throw new AccessError("Der Mailserver hat die Anmeldung des Master-Users abgelehnt.");
    }
    throw error;
  }
  try {
    return await fn(client);
  } finally {
    await closeClient(client);
  }
}

export interface ServerProbe {
  reachable: boolean;
  error?: string;
  /** Nur bei TLS oder STARTTLS. */
  certificate?: { validTo: Date; authorized: boolean; authorizationError?: string; subject?: string };
}

/**
 * Prüft Erreichbarkeit und Zertifikat ohne Anmeldung: Begrüßung lesen, bei STARTTLS auf TLS umschalten.
 * Zertifikate werden hier nicht abgelehnt, sondern bewertet (abgelaufen, bald ablaufend, nicht vertrauenswürdig).
 */
export function probeServer(config: Pick<ImapConfig, "host" | "port" | "security">, timeoutMs = 10_000): Promise<ServerProbe> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | tls.TLSSocket;
    const finish = (result: ServerProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ reachable: false, error: "Zeitüberschreitung beim Verbinden." }), timeoutMs);
    const certOf = (secure: tls.TLSSocket): ServerProbe["certificate"] => {
      const cert = secure.getPeerCertificate();
      if (!cert || !cert.valid_to) return undefined;
      return {
        validTo: new Date(cert.valid_to),
        authorized: secure.authorized,
        authorizationError: secure.authorizationError ? String(secure.authorizationError) : undefined,
        subject: typeof cert.subject?.CN === "string" ? cert.subject.CN : undefined,
      };
    };
    const servername = net.isIP(config.host) ? undefined : config.host;
    const onError = (error: Error) => finish({ reachable: false, error: error.message });

    if (config.security === "tls") {
      const secure = tls.connect({ host: config.host, port: config.port, servername, rejectUnauthorized: false });
      socket = secure;
      secure.once("error", onError);
      secure.once("secureConnect", () => {
        const certificate = certOf(secure);
        secure.once("data", (data) => finish({ reachable: /^\* (OK|PREAUTH)/.test(data.toString()), certificate }));
      });
      return;
    }
    const plain = net.connect({ host: config.host, port: config.port });
    socket = plain;
    plain.once("error", onError);
    let buffer = "";
    let stage: "greeting" | "starttls" = "greeting";
    plain.on("data", (data) => {
      buffer += data.toString();
      if (!buffer.includes("\r\n")) return;
      const line = buffer.slice(0, buffer.indexOf("\r\n"));
      buffer = buffer.slice(buffer.indexOf("\r\n") + 2);
      if (stage === "greeting") {
        if (!/^\* (OK|PREAUTH)/.test(line)) return finish({ reachable: false, error: `Unerwartete Begrüßung: ${line.slice(0, 80)}` });
        if (config.security === "none") return finish({ reachable: true });
        stage = "starttls";
        plain.write("dt1 STARTTLS\r\n");
        return;
      }
      if (!line.startsWith("dt1 ")) return;
      if (!/^dt1 OK/i.test(line)) return finish({ reachable: true, error: "Der Server bietet kein STARTTLS an." });
      plain.removeAllListeners("data");
      const secure = tls.connect({ socket: plain, servername, rejectUnauthorized: false });
      socket = secure;
      secure.once("error", onError);
      secure.once("secureConnect", () => finish({ reachable: true, certificate: certOf(secure) }));
    });
  });
}
