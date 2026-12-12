import { createHash, randomBytes, randomInt } from "node:crypto";

/** Zufallswert für Cookies und Kennungen. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Gut lesbarer Einrichtungscode, z.B. "K7QM-4XPA-9WTR". Ohne leicht verwechselbare Zeichen. */
export function readableCode(groups = 3, groupLength = 4): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const parts: string[] = [];
  for (let g = 0; g < groups; g++) {
    let part = "";
    for (let i = 0; i < groupLength; i++) part += alphabet[randomInt(alphabet.length)];
    parts.push(part);
  }
  return parts.join("-");
}

/** Vereinheitlicht eingegebene Codes: Groß-/Kleinschreibung, Leerzeichen und Bindestriche egal. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
