import { BlockList, isIP } from "node:net";
import os from "node:os";
import { isPublicAddress } from "../oauth/cimd.js";
import { plainAddress } from "./networks.js";

/** Adressen, mit denen sich Data Town im Auftrag eines Nutzers nicht verbindet („Anbindung prüfen“, betreute Instanzen). */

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
