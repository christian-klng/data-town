import { BlockList, isIP } from "node:net";

/**
 * Sperrregel „Nur aus bestimmten Netzen“ (KONZEPT.md, Abschnitt 9): Ein MCP nimmt Aufrufe nur von eingetragenen
 * Adressen an. Eine zweite Hürde neben der Anmeldung, kein Ersatz dafür.
 */

export const MAX_NETWORKS = 50;

/** IPv4-Adressen kommen auf IPv6-Sockets als ::ffff:1.2.3.4 an. */
export function plainAddress(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
}

/** Einheitliche Schreibweise einer Adresse oder eines Netzes. null = ungültig, auch /0, denn das wäre „von überall“. */
export function normalizeNetwork(input: string): string | null {
  const [rawAddress = "", rawPrefix, ...rest] = input.trim().toLowerCase().split("/");
  const address = plainAddress(rawAddress);
  const family = isIP(address);
  if (!family || address.includes("%") || rest.length) return null;
  if (rawPrefix === undefined) return address;
  const max = family === 4 ? 32 : 128;
  const prefix = /^\d{1,3}$/.test(rawPrefix) ? Number(rawPrefix) : 0;
  if (prefix < 1 || prefix > max) return null;
  return prefix === max ? address : `${address}/${prefix}`;
}

/** Liegt die Adresse in einem der Netze? Ohne Netze: ja. */
export function networkAllowed(networks: readonly string[], clientAddress: string): boolean {
  if (networks.length === 0) return true;
  const address = plainAddress(clientAddress);
  const family = isIP(address);
  if (!family) return false;
  const list = new BlockList();
  for (const network of networks) {
    const [base, prefix] = network.split("/") as [string, string?];
    const type = isIP(base) === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(base, type);
    else list.addSubnet(base, Number(prefix), type);
  }
  return list.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** Meldung für KI-Client und Person. Sie nennt die gesehene Adresse, im Protokoll steht sie nicht. */
export function networkMessage(clientAddress: string): string {
  return `Gesperrt durch Regel: Dieser Zugang ist nur aus freigegebenen Netzen erreichbar. Der Aufruf kam von ${plainAddress(clientAddress)}.`;
}
