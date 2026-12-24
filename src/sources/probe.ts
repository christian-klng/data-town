import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net, { BlockList, isIP } from "node:net";
import os from "node:os";
import tls from "node:tls";
import { isPublicAddress } from "../oauth/cimd.js";
import { plainAddress } from "../safety/networks.js";

/**
 * „Anbindung prüfen“ (KONZEPT.md, Abschnitt 5): Was zeigt ein fremder Server ohne Anmeldung, gesehen aus dem Netz der
 * Instanz? Das Ergebnis hilft, einen neuen Connector zu bauen. data-town sendet es nirgendwohin.
 *
 * Kein Werkzeug zum Ausspähen von Netzen: feste Ports und Abfragen, gesperrte Adressen, verbunden wird genau mit der
 * geprüften Adresse, Weiterleitungen werden nicht verfolgt. Der Bericht nennt weder Server noch Inhalte der Antworten.
 */

export type ProbeOutcome = "reachable" | "unreachable" | "unresolved" | "blocked";

export interface ProbeCheck {
  id: string;
  label: string;
  status: "green" | "yellow" | "red";
  message: string;
}

export interface ProbeResult {
  outcome: ProbeOutcome;
  checks: ProbeCheck[];
  /** Namen der erkannten Schnittstellen, auch fürs Log. */
  found: string[];
  report: string;
}

export interface ProbeTarget {
  host: string;
  scheme: "https" | "http";
  /** Nur, wenn in der Adresse angegeben. */
  port: number | null;
}

type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface ProbeOptions {
  /** Betreute Instanz: nur Adressen im öffentlichen Internet. */
  managed: boolean;
  version: string;
  /** Für Tests austauschbar. */
  lookup?: LookupFn;
  isBlocked?: (address: string) => boolean;
  ports?: { https: number; http: number; imaps: number; imap: number };
  timeoutMs?: number;
}

/** Ports, die in der Adresse stehen dürfen. */
export const WEB_PORTS = [80, 443, 5000, 5001, 8000, 8080, 8443, 9443];
const DEFAULT_PORTS = { https: 443, http: 80, imaps: 993, imap: 143 };
const TIMEOUT_MS = 8_000;
const MAX_BODY = 16 * 1024;
const SERVER = "‹Server›";

/** Zerlegt die Eingabe. Pfad und Abfrage zählen nicht. string = Fehlermeldung. */
export function parseTarget(input: string): ProbeTarget | string {
  const text = input.trim();
  const invalid = "Bitte die Adresse des Servers angeben, z.B. mail.firma.de.";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  if (!text || !URL.canParse(withScheme)) return invalid;
  const url = new URL(withScheme);
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Die Adresse beginnt mit https:// oder http://.";
  if (url.username || url.password) return "Bitte die Adresse ohne Zugangsdaten angeben.";
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return invalid;
  const port = url.port ? Number(url.port) : null;
  if (port !== null && !WEB_PORTS.includes(port)) return `Geprüft werden nur diese Ports: ${WEB_PORTS.join(", ")}.`;
  return { host, scheme: url.protocol === "https:" ? "https" : "http", port };
}

// ---- Gesperrte Adressen ---------------------------------------------------------------------------------------------

const ALWAYS_BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // Link-Local, Metadaten bei den meisten Cloud-Anbietern
  ["100.100.100.200", 32], // Metadaten Alibaba
  ["168.63.129.16", 32], // Azure
  ["192.0.0.192", 32], // Oracle
  ["224.0.0.0", 3], // Multicast, reserviert
] as const) {
  ALWAYS_BLOCKED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96], // Loopback, unbestimmt, eingebettetes IPv4
  ["fe80::", 10],
  ["fd00:ec2::", 32], // Metadaten AWS
  ["fd20:ce::", 32], // Metadaten Google
  ["ff00::", 8],
  ["64:ff9b::", 96], // NAT64, 6to4 und Teredo betten IPv4 ein
  ["2002::", 16],
  ["2001::", 32],
] as const) {
  ALWAYS_BLOCKED.addSubnet(network, prefix, "ipv6");
}

/** Eigene Adressen samt direkt angeschlossener Netze: Im Container sind das die Docker-Netze mit Datenbank und Nachbarn. */
function ownNetworks(): BlockList {
  const list = new BlockList();
  for (const entry of Object.values(os.networkInterfaces()).flat()) {
    if (!entry) continue;
    const type = entry.family === "IPv6" ? "ipv6" : "ipv4";
    list.addAddress(entry.address, type);
    const prefix = Number(entry.cidr?.split("/")[1]);
    if (prefix > 0) list.addSubnet(entry.address, prefix, type);
  }
  return list;
}

export function isBlockedAddress(address: string, managed: boolean): boolean {
  // IPv4 auf IPv6 (::ffff:7f00:1) in die übliche Schreibweise bringen, damit keine Regel daran vorbeigeht.
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  const plain = hex
    ? [parseInt(hex[1]!, 16) >> 8, parseInt(hex[1]!, 16) & 255, parseInt(hex[2]!, 16) >> 8, parseInt(hex[2]!, 16) & 255].join(".")
    : plainAddress(address);
  const family = isIP(plain);
  if (!family) return true;
  const type = family === 6 ? "ipv6" : "ipv4";
  return ALWAYS_BLOCKED.check(plain, type) || ownNetworks().check(plain, type) || (managed && !isPublicAddress(plain));
}

// ---- Einzelne Abfragen ------------------------------------------------------------------------------------------------

interface Endpoint {
  host: string;
  address: string;
  family: number;
  timeoutMs: number;
}

/** Nur der Code: Die Meldungen von Node enthalten oft Name und Adresse des Servers. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? code : "Fehler";
}

function connectText(code: string): string {
  if (code === "ETIMEDOUT") return "antwortet nicht (vermutlich eine Firewall)";
  if (code === "ECONNREFUSED") return "lehnt die Verbindung ab (dort läuft kein Dienst)";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "ist aus diesem Netz nicht erreichbar";
  return `ist nicht erreichbar (${code})`;
}

interface PortResult {
  /** TCP-Verbindung kam zustande. */
  open: boolean;
  /** Bei TLS: Handshake gelungen. */
  secure: boolean;
  error?: string;
  protocol?: string | null;
  certificate?: { validTo: Date; problem: string | null };
  greeting?: string;
}

/** Verbindet, handelt bei `secure` TLS aus und liest auf Wunsch die Begrüßung (IMAP). */
function checkPort(to: Endpoint, port: number, options: { secure: boolean; greeting?: boolean }): Promise<PortResult> {
  return new Promise((resolve) => {
    const result: PortResult = { open: false, secure: false };
    const base = { host: to.address, port };
    // Nicht vertrauenswürdige Zertifikate werden bewertet, nicht abgelehnt: Es fließen keine Zugangsdaten.
    const socket = options.secure
      ? tls.connect({ ...base, servername: isIP(to.host) ? undefined : to.host, rejectUnauthorized: false })
      : net.connect(base);
    let done = false;
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(error ? { ...result, error } : result);
    };
    const timer = setTimeout(() => finish("ETIMEDOUT"), to.timeoutMs);
    socket.on("error", (error) => finish(errorCode(error)));
    socket.on("close", () => finish("ECONNRESET"));
    socket.once("connect", () => {
      result.open = true;
      if (!options.secure && !options.greeting) finish();
    });
    if (options.secure) {
      socket.once("secureConnect", () => {
        const secure = socket as tls.TLSSocket;
        result.secure = true;
        result.protocol = secure.getProtocol();
        const cert = secure.getPeerCertificate();
        if (cert?.valid_to) {
          const problem = secure.authorized ? null : String((secure.authorizationError as unknown as { code?: string } | null)?.code ?? secure.authorizationError ?? "unbekannt");
          result.certificate = { validTo: new Date(cert.valid_to), problem: problem && /^[A-Z0-9_]{1,60}$/.test(problem) ? problem : problem && "unbekannt" };
        }
        if (!options.greeting) finish();
      });
    }
    if (options.greeting) {
      socket.once("data", (data: Buffer) => {
        result.greeting = data.toString("latin1").slice(0, 200);
        finish();
      });
    }
  });
}

interface WebAnswer {
  status: number;
  auth: string[];
  location: string | null;
  headers: http.IncomingHttpHeaders;
  /** Anfang der Antwort, nur zum Erkennen. Kommt nie in Ergebnis oder Bericht. */
  body: string;
}

/** Anmeldearten aus WWW-Authenticate, ohne Parameter wie realm. */
export function authSchemes(values: readonly string[]): string[] {
  const schemes = new Set<string>();
  for (const value of values) {
    for (const part of value.replace(/"(?:[^"\\]|\\.)*"/g, '""').split(",")) {
      const match = /^\s*([A-Za-z][A-Za-z0-9-]{1,29})(?:\s+\S.*)?\s*$/.exec(part);
      if (match) schemes.add(match[1]!);
    }
  }
  return [...schemes];
}

function get(to: Endpoint, scheme: "https" | "http", port: number, path: string): Promise<WebAnswer | null> {
  return new Promise((resolve) => {
    const signal = AbortSignal.timeout(to.timeoutMs);
    const host = isIP(to.host) === 6 ? `[${to.host}]` : to.host;
    const request = (scheme === "https" ? https : http).request(
      new URL(path, `${scheme}://${host}:${port}`),
      {
        method: "GET",
        headers: { "user-agent": "data-town", accept: "*/*" },
        agent: false,
        signal,
        rejectUnauthorized: false,
        // Genau die geprüfte Adresse, kein zweites Auflösen.
        lookup: ((_host: string, opts: { all?: boolean }, callback: (...args: unknown[]) => void) =>
          opts?.all ? callback(null, [{ address: to.address, family: to.family }]) : callback(null, to.address, to.family)) as never,
      } as https.RequestOptions,
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => {
          resolve({
            status: response.statusCode ?? 0,
            auth: authSchemes(response.headersDistinct["www-authenticate"] ?? []),
            location: response.headers.location ?? null,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8").slice(0, MAX_BODY),
          });
          request.destroy();
        };
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_BODY) finish();
        });
        response.on("end", finish);
        response.on("error", finish);
      },
    );
    request.on("error", () => resolve(null));
    request.end();
  });
}

// ---- Bekannte Schnittstellen --------------------------------------------------------------------------------------------

interface KnownInterface {
  id: string;
  label: string;
  path: string;
  /** `none`: Antwort auf eine Adresse, die es nicht gibt. Manche Server antworten auf alles gleich. */
  detect(answer: WebAnswer, none: WebAnswer | null): boolean;
  /** Version aus einer Kopfzeile. */
  versionHeader?: string;
  /** Dafür gibt es schon eine Quelle. */
  existing?: string;
}

const asksLogin = (answer: WebAnswer, none: WebAnswer | null) => answer.status === 401 && none?.status !== 401;

const INTERFACES: KnownInterface[] = [
  { id: "ews", label: "Exchange (EWS)", path: "/EWS/Exchange.asmx", detect: asksLogin, existing: "Exchange" },
  {
    id: "owa",
    label: "Outlook im Web",
    path: "/owa/auth/logon.aspx",
    versionHeader: "x-owa-version",
    detect: (answer) => typeof answer.headers["x-owa-version"] === "string",
  },
  {
    id: "sharepoint",
    label: "SharePoint",
    path: "/_api/web",
    versionHeader: "microsoftsharepointteamservices",
    detect: (answer) => "microsoftsharepointteamservices" in answer.headers || "sprequestguid" in answer.headers,
  },
  {
    id: "caldav",
    label: "Kalender (CalDAV)",
    path: "/.well-known/caldav",
    detect: (answer, none) => asksLogin(answer, none) || (answer.status >= 301 && answer.status <= 308 && /dav|cal/i.test(pathOf(answer.location))),
  },
  {
    id: "nextcloud",
    label: "Nextcloud",
    path: "/status.php",
    existing: "Nextcloud",
    detect: (answer) => answer.status === 200 && answer.body.includes('"productname"') && answer.body.includes('"installed"'),
  },
  {
    id: "wordpress",
    label: "WordPress",
    path: "/wp-json/",
    detect: (answer) => String(answer.headers.link ?? "").includes("https://api.w.org/") || (answer.status === 200 && answer.body.includes('"namespaces"') && answer.body.includes("wp/v2")),
  },
];

/** Pfad einer Weiterleitung, ohne die Prüfadresse selbst: /.well-known/caldav → /.well-known/caldav/ zählt nicht. */
function pathOf(location: string | null): string {
  if (!location || !URL.canParse(location, "https://x.invalid")) return "";
  const path = new URL(location, "https://x.invalid").pathname;
  return path.startsWith("/.well-known/") ? "" : path;
}

// ---- Bericht --------------------------------------------------------------------------------------------------------------

/** Wohin eine Weiterleitung zeigt, ohne fremde Namen und ohne Abfrage (sie kann Kennungen enthalten). */
function redirectText(location: string, host: string): string {
  if (!URL.canParse(location, `https://${SERVER_HOST}`)) return "unbekannt";
  const url = new URL(location, `https://${SERVER_HOST}`);
  const same = url.hostname === SERVER_HOST || url.hostname.toLowerCase() === host.toLowerCase();
  return `${same ? SERVER : "‹anderer Server›"}${url.pathname.slice(0, 100)}`;
}
const SERVER_HOST = "server.invalid";

function redactor(host: string, addresses: string[]): (text: string) => string {
  const secrets = [host, ...addresses].filter(Boolean).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![\\w.-])(?:${secrets.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w-])`, "gi");
  return (text) => text.replace(pattern, SERVER);
}

const headerText = (value: unknown) => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, "").slice(0, 60) : "");
const day = (date: Date) => (Number.isNaN(date.getTime()) ? "unbekannt" : date.toISOString().slice(0, 10));

const CERT_PROBLEMS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: "selbst signiert",
  SELF_SIGNED_CERT_IN_CHAIN: "von einer eigenen Zertifizierungsstelle",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "Zwischenzertifikat fehlt oder Aussteller unbekannt",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "Aussteller unbekannt",
  CERT_HAS_EXPIRED: "abgelaufen",
  ERR_TLS_CERT_ALTNAME_INVALID: "für einen anderen Namen ausgestellt",
};

function certificateCheck(certificate: NonNullable<PortResult["certificate"]>): ProbeCheck {
  const { validTo, problem } = certificate;
  return problem
    ? { id: "certificate", label: "Zertifikat", status: "yellow", message: `Nicht vertrauenswürdig: ${CERT_PROBLEMS[problem] ?? problem}. Gültig bis ${day(validTo)}.` }
    : { id: "certificate", label: "Zertifikat", status: "green", message: `Vertrauenswürdig, gültig bis ${day(validTo)}.` };
}

/** Führt die Prüfung aus. Wirft nicht: Jeder Fehler ist ein Ergebnis. */
export async function probe(target: ProbeTarget, purpose: string, options: ProbeOptions): Promise<ProbeResult> {
  const lookup: LookupFn = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
  const isBlocked = options.isBlocked ?? ((address: string) => isBlockedAddress(address, options.managed));
  const ports = options.ports ?? DEFAULT_PORTS;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const checks: ProbeCheck[] = [];
  const found: string[] = [];
  const lines: string[] = [];
  let addresses: { address: string; family: number }[] = [];

  const finish = (outcome: ProbeOutcome): ProbeResult => {
    const redact = redactor(target.host, addresses.map((entry) => entry.address));
    const report = [
      `Data Town ${options.version} · Anbindung prüfen · ${day(new Date())}`,
      `Instanz: ${options.managed ? "betreut" : "selbst betrieben"}`,
      ...lines.map(redact),
      "",
      `Gewünscht: ${purpose}`,
    ].join("\n");
    return { outcome, checks: checks.map((check) => ({ ...check, message: redact(check.message) })), found, report };
  };

  // Name auflösen und alle Adressen prüfen, bevor irgendeine Verbindung entsteht.
  let timer: NodeJS.Timeout | undefined;
  try {
    addresses = await Promise.race([
      lookup(target.host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
      }),
    ]);
  } catch (error) {
    lines.push(`DNS: ${errorCode(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!addresses.length) {
    if (!lines.length) lines.push("DNS: keine Adresse");
    checks.push({ id: "dns", label: "Name", status: "red", message: "Der Name lässt sich aus dem Netz der Instanz nicht auflösen. Ist er richtig geschrieben oder nur intern bekannt?" });
    return finish("unresolved");
  }
  if (addresses.some((entry) => isBlocked(entry.address))) {
    lines.push("DNS: gesperrte Adresse, nicht geprüft");
    checks.push({
      id: "dns",
      label: "Adresse",
      status: "red",
      message: options.managed
        ? "Diese Adresse liegt nicht im öffentlichen Internet. Bei betreuten Instanzen prüft Data Town nur öffentlich erreichbare Server."
        : "Diese Adresse gehört zur Instanz selbst, zu ihrem Docker-Netz oder zu einem gesperrten Bereich und wird nicht geprüft.",
    });
    return finish("blocked");
  }
  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0]!;
  lines.push(`DNS: ${addresses.length} Adresse(n), ${isPublicAddress(plainAddress(chosen.address)) ? "öffentlich" : "internes Netz"}, geprüft über IPv${chosen.family}`);
  const to: Endpoint = { host: target.host, address: chosen.address, family: chosen.family, timeoutMs };

  // Web-Zugang: erst HTTPS, sonst unverschlüsselt. IMAP nebenbei, es ist oft der einfachste Weg zu Mails.
  const imapPromise = Promise.all([checkPort(to, ports.imaps, { secure: true, greeting: true }), checkPort(to, ports.imap, { secure: false, greeting: true })]);
  let web: { scheme: "https" | "http"; port: number } | null = null;
  let failure = "";
  if (target.scheme === "https") {
    const port = target.port ?? ports.https;
    const result = await checkPort(to, port, { secure: true });
    if (result.secure) {
      web = { scheme: "https", port };
      checks.push({ id: "reach", label: "Erreichbar", status: "green", message: `Port ${port}, verschlüsselt (${result.protocol ?? "TLS"}).` });
      lines.push(`HTTPS ${port}: offen, ${result.protocol ?? "TLS"}`);
      if (result.certificate) {
        checks.push(certificateCheck(result.certificate));
        lines.push(`Zertifikat: ${result.certificate.problem ?? "vertrauenswürdig"}, gültig bis ${day(result.certificate.validTo)}`);
      }
    } else {
      failure = result.open ? `Port ${port} ist offen, aber die verschlüsselte Verbindung scheitert (${result.error}).` : `Port ${port} ${connectText(result.error ?? "Fehler")}.`;
      lines.push(`HTTPS ${port}: ${result.open ? "offen, TLS scheitert" : "keine Verbindung"} (${result.error})`);
    }
  }
  if (!web) {
    const port = target.port ?? ports.http;
    const result = await checkPort(to, port, { secure: false });
    lines.push(`HTTP ${port}: ${result.open ? "offen" : `keine Verbindung (${result.error})`}`);
    if (result.open) web = { scheme: "http", port };
    else if (!failure) failure = `Port ${port} ${connectText(result.error ?? "Fehler")}.`;
    if (result.open) {
      checks.push({ id: "reach", label: "Erreichbar", status: "yellow", message: `Port ${port}, aber nur unverschlüsselt.${failure ? ` ${failure}` : ""}` });
    }
  }

  if (web) {
    const { scheme, port } = web;
    const [root, none, ...answers] = await Promise.all(["/", "/data-town-pruefung-gibt-es-nicht", ...INTERFACES.map((entry) => entry.path)].map((path) => get(to, scheme, port, path)));
    const describe = (answer: WebAnswer | null | undefined) =>
      answer
        ? [`HTTP ${answer.status}`, answer.auth.length ? `Anmeldung ${answer.auth.join(", ")}` : "", answer.location ? `Weiterleitung → ${redirectText(answer.location, target.host)}` : ""].filter(Boolean).join(", ")
        : "keine Antwort";
    lines.push(`Server: ${headerText(root?.headers.server) || "nicht genannt"}`, `/: ${describe(root)}`, `Unbekannte Adresse: ${describe(none)}`);

    const schemes = new Set(root?.auth ?? []);
    INTERFACES.forEach((entry, index) => {
      const answer = answers[index] ?? null;
      const detected = answer !== null && entry.detect(answer, none ?? null);
      const version = detected && entry.versionHeader ? headerText(answer.headers[entry.versionHeader]) : "";
      lines.push(`${entry.label} ${entry.path}: ${detected ? "erkannt" : "nicht erkannt"}, ${describe(answer)}${version ? `, Version ${version}` : ""}`);
      if (!detected) return;
      found.push(entry.label);
      for (const name of answer.auth) schemes.add(name);
      checks.push({
        id: entry.id,
        label: entry.label,
        status: "green",
        message: `Gefunden${version ? `, Version ${version}` : ""}${answer.auth.length ? `, Anmeldung mit ${answer.auth.join(", ")}` : ""}.${entry.existing ? ` Dafür gibt es schon die Quelle „${entry.existing}“.` : ""}`,
      });
    });
    checks.push(
      schemes.size
        ? { id: "auth", label: "Anmeldearten", status: "green", message: `${[...schemes].join(", ")}.` }
        : { id: "auth", label: "Anmeldearten", status: "yellow", message: "Der Server nennt keine. Viele Dienste melden sich über eine eigene Seite an." },
    );
  } else {
    checks.push({ id: "reach", label: "Erreichbar", status: "red", message: failure });
  }

  const imap = await imapPromise;
  imap.forEach((result, index) => {
    const port = index === 0 ? ports.imaps : ports.imap;
    const speaks = /^\* (OK|PREAUTH)/i.test(result.greeting ?? "");
    lines.push(`IMAP ${port}: ${speaks ? "antwortet" : result.open ? `offen, aber kein IMAP${result.error ? ` (${result.error})` : ""}` : `keine Verbindung (${result.error})`}`);
    if (speaks && !found.includes("IMAP")) {
      found.push("IMAP");
      checks.push({ id: "imap", label: "Mail (IMAP)", status: "green", message: `Gefunden auf Port ${port}. Dafür gibt es schon die Quelle „Mail (IMAP)“.` });
    }
  });

  if (web && !found.length) {
    checks.push({ id: "interfaces", label: "Schnittstellen", status: "yellow", message: "Keine bekannte gefunden. Der Bericht hilft trotzdem." });
  }
  return finish(web || found.length ? "reachable" : "unreachable");
}
