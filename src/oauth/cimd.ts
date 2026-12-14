import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import type { AnySql } from "../auth/users.js";
import { getClient, OAuthError, validateRedirectUri, type OAuthClient } from "./oauth.js";

/**
 * Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document, MCP 2026-07-28):
 * Die client_id ist eine HTTPS-Adresse, unter der der Client seine Angaben veröffentlicht. data-town lädt das
 * Dokument beim Anmelden, prüft es und merkt es sich als Zeile in oauth_clients (Art „cimd“).
 *
 * Angenommen wird jede HTTPS-Adresse (KONZEPT.md 13). Schutz gegen SSRF: nur HTTPS mit Pfad, der Name muss auf
 * öffentliche Adressen zeigen und es wird genau mit der geprüften Adresse verbunden, keine Weiterleitungen,
 * Zeitlimit und Größenlimit.
 */

export const CIMD_TIMEOUT_MS = 5000;
export const CIMD_MAX_BYTES = 64 * 1024;
const MIN_CACHE_SECONDS = 60;
const DEFAULT_CACHE_SECONDS = 3600;
const MAX_CACHE_SECONDS = 24 * 3600;

export interface MetadataResponse {
  status: number;
  cacheControl?: string;
  body: string;
}

/** Holt ein Metadaten-Dokument. Für Tests austauschbar; im Betrieb safeMetadataFetcher. */
export type MetadataFetcher = (url: URL) => Promise<MetadataResponse>;

export function isCimdClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

/** Prüft die Form der client_id nach dem Entwurf (Abschnitt 3): HTTPS, Pfad, keine Fragmente, Anmeldedaten oder Punkt-Segmente. */
export function parseClientIdUrl(clientId: string): URL {
  const invalid = (why: string) => new OAuthError("invalid_client", `client_id ist keine gültige Adresse eines Client-Dokuments: ${why}`);
  if (clientId.length > 2000) throw invalid("zu lang");
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw invalid("keine URL");
  }
  if (url.protocol !== "https:") throw invalid("nur https");
  if (url.username || url.password) throw invalid("keine Anmeldedaten in der Adresse");
  if (url.hash || clientId.includes("#")) throw invalid("kein Fragment");
  if (url.pathname === "/" || url.pathname === "") throw invalid("Pfad fehlt");
  // Nur die normalisierte Form ist gültig: Das schließt Punkt-Segmente (./ ../) aus, und eine Adresse tritt nicht
  // in mehreren Schreibweisen als Client auf.
  if (url.toString() !== clientId) throw invalid("nicht in normalisierter Form");
  return url;
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function isPublicIpv4(address: string): boolean {
  const p = ipv4Parts(address);
  if (!p) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // dieses Netz, privat, Loopback, Multicast, reserviert
  if (a === 100 && b >= 64 && b <= 127) return false; // Carrier-Grade-NAT
  if (a === 169 && b === 254) return false; // Link-Local (z.B. Cloud-Metadaten)
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF-Protokolle, Dokumentation
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmark
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/** Nur Adressen im öffentlichen Internet. Alles Lokale, Private und Reservierte gilt als nicht öffentlich. */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version !== 6) return false;
  const lower = address.toLowerCase();
  const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isPublicIpv4(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(lower)) return false; // eingebettetes IPv4 in Hex-Schreibweise
  // Global Unicast ist 2000::/3, alles andere (Loopback, ULA fc00::/7, Link-Local fe80::/10, Multicast …) nicht.
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if (Number.isNaN(first) || first < 0x2000 || first > 0x3fff) return false;
  if (lower.startsWith("2001:db8:") || lower.startsWith("2001:0db8:")) return false; // Dokumentation
  if (/^2001:0*:/.test(lower)) return false; // Teredo 2001::/32
  if (lower.startsWith("2002:")) return false; // 6to4 bettet IPv4 ein
  return true;
}

type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

/**
 * Abruf übers Netz: Name auflösen, alle Adressen müssen öffentlich sein, dann genau mit der geprüften Adresse
 * verbinden (kein zweites Auflösen, das anders antworten könnte). Keine Weiterleitungen, Gesamtzeit- und Größenlimit.
 */
export function safeMetadataFetcher(options: { lookup?: LookupFn; timeoutMs?: number; maxBytes?: number } = {}): MetadataFetcher {
  const lookup: LookupFn = options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
  const timeoutMs = options.timeoutMs ?? CIMD_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CIMD_MAX_BYTES;
  return async (url) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await Promise.race([
      lookup(hostname),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Zeitüberschreitung")))),
    ]);
    if (addresses.length === 0) throw new Error("Name nicht auflösbar");
    const blocked = addresses.find((entry) => !isPublicAddress(entry.address));
    if (blocked) throw new Error(`Adresse ${blocked.address} ist nicht öffentlich`);
    const target = addresses[0]!;

    return new Promise<MetadataResponse>((resolve, reject) => {
      const request = https.request(
        url,
        {
          method: "GET",
          headers: { accept: "application/json", "user-agent": "data-town" },
          agent: false,
          signal,
          lookup: ((_host: string, opts: { all?: boolean }, callback: (...args: unknown[]) => void) =>
            opts?.all
              ? callback(null, [{ address: target.address, family: target.family }])
              : callback(null, target.address, target.family)) as never,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              request.destroy(new Error(`Dokument größer als ${maxBytes} Bytes`));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const cacheControl = response.headers["cache-control"];
            resolve({ status: response.statusCode ?? 0, cacheControl, body: Buffer.concat(chunks).toString("utf8") });
          });
          response.on("error", reject);
        },
      );
      request.on("error", (error) => reject(signal.aborted ? new Error("Zeitüberschreitung") : error));
      request.end();
    });
  };
}

/** Wie lange ein Dokument gilt: nach Cache-Control, mindestens 1 Minute, höchstens 24 Stunden, sonst 1 Stunde. */
export function cacheSeconds(cacheControl: string | undefined): number {
  if (!cacheControl) return DEFAULT_CACHE_SECONDS;
  const directives = cacheControl.toLowerCase().split(",").map((part) => part.trim());
  if (directives.some((d) => d === "no-store" || d === "no-cache")) return MIN_CACHE_SECONDS;
  const maxAge = directives.find((d) => d.startsWith("max-age="));
  const seconds = maxAge ? Number(maxAge.slice(8)) : NaN;
  if (!Number.isFinite(seconds)) return DEFAULT_CACHE_SECONDS;
  return Math.min(MAX_CACHE_SECONDS, Math.max(MIN_CACHE_SECONDS, Math.floor(seconds)));
}

export interface ClientMetadata {
  name: string;
  redirectUris: string[];
  extra: Record<string, string>;
}

/** Prüft das Dokument. Nur öffentliche Clients (Anmeldung am Token-Endpunkt mit „none“), wie Claude und ChatGPT. */
export function parseClientMetadata(url: URL, body: string): ClientMetadata {
  const invalid = (why: string) => new OAuthError("invalid_client", `Client-Dokument ungültig: ${why}`);
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    throw invalid("kein JSON");
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw invalid("kein JSON-Objekt");
  const d = doc as Record<string, unknown>;
  if (d.client_id !== url.toString()) throw invalid("client_id stimmt nicht mit der Adresse überein");
  if ("client_secret" in d || "client_secret_expires_at" in d) throw invalid("darf kein client_secret enthalten");
  if (typeof d.client_name !== "string" || !d.client_name.trim()) throw invalid("client_name fehlt");

  const uris = d.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20) throw invalid("redirect_uris fehlt oder ist leer");
  for (const uri of uris) {
    const problem = typeof uri === "string" && uri.length <= 2000 ? validateRedirectUri(uri) : "ungültige redirect_uri";
    if (problem) throw invalid(problem);
  }

  const methods = [
    ...(Array.isArray(d.token_endpoint_auth_methods_supported) ? d.token_endpoint_auth_methods_supported : []),
    ...(typeof d.token_endpoint_auth_method === "string" ? [d.token_endpoint_auth_method] : []),
  ];
  if (methods.length > 0 && !methods.includes("none")) {
    throw invalid("Unterstützt werden nur öffentliche Clients (token_endpoint_auth_method none).");
  }
  if (d.grant_types !== undefined && (!Array.isArray(d.grant_types) || !d.grant_types.includes("authorization_code"))) {
    throw invalid("grant_types muss authorization_code enthalten");
  }

  // Name mit Domain: In Log, Verbindungsliste und Zustimmung steht so immer, wer dahinter steht.
  const host = url.hostname;
  const ownName = d.client_name.trim().slice(0, 150);
  const extra = Object.fromEntries(
    ["client_uri", "logo_uri", "software_id", "software_version"]
      .filter((key) => typeof d[key] === "string")
      .map((key) => [key, String(d[key]).slice(0, 500)]),
  );
  return { name: `${ownName} (${host})`, redirectUris: uris as string[], extra };
}

/**
 * Client zu einer client_id. Bei CIMD aus dem Zwischenspeicher oder frisch geladen: `fresh` (bei /oauth/authorize)
 * lädt neu, sobald der Zwischenspeicher abgelaufen ist. Am Token-Endpunkt genügt die gespeicherte Zeile, denn die
 * Rückleitung wurde schon bei der Anmeldung geprüft.
 */
export async function resolveClient(
  sql: AnySql,
  clientId: string,
  options: { fetcher: MetadataFetcher; fresh: boolean },
): Promise<OAuthClient | null> {
  if (!isCimdClientId(clientId)) return getClient(sql, clientId);
  const url = parseClientIdUrl(clientId);
  const [cached] = await sql<{ valid: boolean }[]>`
    select metadata_expires_at > now() as valid from oauth_clients where id = ${clientId} and kind = 'cimd'`;
  if (cached && (cached.valid || !options.fresh)) return getClient(sql, clientId);
  if (!options.fresh) return null;

  let response: MetadataResponse;
  try {
    response = await options.fetcher(url);
  } catch (error) {
    throw new OAuthError("invalid_client", `Client-Dokument nicht abrufbar: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.status !== 200) throw new OAuthError("invalid_client", `Client-Dokument nicht abrufbar: HTTP ${response.status}`);
  const metadata = parseClientMetadata(url, response.body);
  const seconds = cacheSeconds(response.cacheControl);
  await sql`
    insert into oauth_clients (id, secret_hash, name, redirect_uris, token_endpoint_auth_method, metadata, kind,
      metadata_fetched_at, metadata_expires_at)
    values (${clientId}, null, ${metadata.name}, ${sql.json(metadata.redirectUris)}, 'none', ${sql.json(metadata.extra)}, 'cimd',
      now(), now() + make_interval(secs => ${seconds}))
    on conflict (id) do update set name = excluded.name, redirect_uris = excluded.redirect_uris,
      metadata = excluded.metadata, metadata_fetched_at = excluded.metadata_fetched_at,
      metadata_expires_at = excluded.metadata_expires_at
    where oauth_clients.kind = 'cimd'`;
  return getClient(sql, clientId);
}
