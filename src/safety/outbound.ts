import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import net, { isIP } from "node:net";
import { isBlockedAddress } from "./addresses.js";

/**
 * Ausgehende Verbindungen betreuter Instanzen (DATA_TOWN_MANAGED=true): nur zu Servern im öffentlichen Internet.
 *
 * Adressen von Quellen und Mailservern trägt der Kunde ein, der Server steht aber im Netz des Betreibers. Ohne diese
 * Sperre ließe sich über Fehlermeldungen herausfinden, welche Rechner und Ports es dort gibt.
 *
 * Die Sperre sitzt an der einen Stelle, durch die jede TCP-Verbindung in Node geht (Socket.connect): fetch, IMAP, SMTP
 * und alle Datenbank-Treiber, auch Weiterleitungen und Adressen, die ein Server selbst nennt (MongoDB). Neue Connectors
 * sind damit ohne Zutun erfasst. Geprüft wird die aufgelöste Adresse, mit der Node danach auch verbindet.
 * Ob der Schutz greift, prüft verifyOutboundGuard bei jedem Start.
 */

export const BLOCKED_CODE = "EADDRBLOCKED";
/** Bewusst eine Meldung für „Name unbekannt“ und „Adresse intern“: Sonst ließen sich interne Namen erraten. */
export const BLOCKED_MESSAGE =
  "Unter dieser Adresse gibt es keinen öffentlich erreichbaren Server. Betreute Instanzen verbinden sich nur mit Servern im Internet.";

export class BlockedAddressError extends Error {
  readonly code: string = BLOCKED_CODE;
  constructor() {
    super(BLOCKED_MESSAGE);
    this.name = "BlockedAddressError";
  }
}

interface ConnectOptions {
  host?: string;
  port?: number | string;
  path?: string;
  lookup?: Lookup;
}
type LookupCallback = (error: Error | null, address?: string | { address: string; family: number }[], family?: number) => void;
type Lookup = (hostname: string, options: object, callback: LookupCallback) => void;
type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;

let active: { alias: string; host: string } | null = null;

const refuse: Lookup = (_hostname, _options, callback) => process.nextTick(callback, new BlockedAddressError());

function isBlocked(address: string): boolean {
  try {
    return isBlockedAddress(address, true);
  } catch {
    return true;
  }
}

function checked(lookup: Lookup): Lookup {
  return (hostname, options, callback) =>
    lookup(hostname, options, (error, address, family) => {
      if (error) {
        const code = (error as { code?: string }).code;
        return callback(code === "ENOTFOUND" || code === "EAI_AGAIN" ? new BlockedAddressError() : error);
      }
      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address ?? ""];
      if (addresses.length === 0 || addresses.some(isBlocked)) return callback(new BlockedAddressError());
      callback(null, address, family);
    });
}

function guarded(options: ConnectOptions): ConnectOptions {
  if (active && options.host === active.alias) return { ...options, host: active.host };
  const host = options.host || "localhost";
  // Lokale Sockets (path) braucht keine Quelle.
  if (options.path || (isIP(host) && isBlocked(host))) return { ...options, path: undefined, host: "blocked.invalid", port: options.port ?? 1, lookup: refuse };
  return { ...options, host, lookup: checked(options.lookup ?? (dnsLookup as unknown as Lookup)) };
}

/**
 * Schaltet die Sperre ein. Die eigene Datenbank liegt im internen Netz und bleibt erreichbar, aber nur über die
 * zurückgegebene Adresse mit einem zufälligen Namen: Als Quelle eingetragen, ist auch sie gesperrt.
 */
export function installOutboundGuard(databaseUrl: string): { databaseUrl: string; uninstall: () => void } {
  if (active) throw new Error("Die Sperre für ausgehende Verbindungen ist schon aktiv.");
  const url = new URL(databaseUrl);
  const own = { alias: `db-${randomBytes(16).toString("hex")}.invalid`, host: url.hostname.replace(/^\[|\]$/g, "") };
  url.hostname = own.alias;
  if (url.hostname !== own.alias) throw new Error("DATABASE_URL hat keinen Servernamen.");

  const prototype = net.Socket.prototype as unknown as { connect: Connect };
  const original = prototype.connect;
  prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const [first, second] = args;
    // net.connect übergibt ein Array [Optionen, Callback] mit einer internen Markierung, die erhalten bleiben muss.
    if (Array.isArray(first)) {
      first[0] = guarded(first[0] as ConnectOptions);
      return original.call(this, first);
    }
    if (typeof first === "object" && first !== null) return original.call(this, guarded(first as ConnectOptions), ...args.slice(1));
    const callback = args.findLast((value) => typeof value === "function");
    const isPath = typeof first === "string" && !/^\d+$/.test(first);
    const options = isPath ? { path: first } : { port: first as number, host: typeof second === "string" ? second : undefined };
    return original.call(this, guarded(options), callback);
  };
  active = own;
  return {
    databaseUrl: url.href,
    uninstall: () => {
      prototype.connect = original;
      active = null;
    },
  };
}

/** Beim Start: Greift die Sperre wirklich? Sonst (z.B. nach einer Änderung in Node) startet die Instanz nicht. */
export async function verifyOutboundGuard(): Promise<void> {
  const viaSocket = new Promise<unknown>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: 59999 });
    socket.once("error", resolve);
    socket.once("connect", () => {
      socket.destroy();
      resolve(null);
    });
  });
  const viaFetch = fetch("http://localhost:59999/").then(() => null, (error: unknown) => error);
  for (const error of await Promise.all([viaSocket, viaFetch])) {
    if (!isBlockedError(error)) throw new Error("Die Sperre interner Adressen (DATA_TOWN_MANAGED) greift nicht.");
  }
}

/** Steckt hinter dem Fehler die Sperre? Treiber und fetch verpacken ihn. */
export function isBlockedError(error: unknown): boolean {
  let current = error as { cause?: unknown; errors?: unknown[] } | null | undefined;
  for (let depth = 0; current && typeof current === "object" && depth < 6; depth += 1) {
    if (current instanceof BlockedAddressError) return true;
    current = (current.cause ?? current.errors?.[0]) as typeof current;
  }
  return false;
}

export function outboundGuardActive(): boolean {
  return active !== null;
}
