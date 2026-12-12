import { createHmac, randomBytes } from "node:crypto";

/**
 * Zweiter Faktor über eine Authenticator-App (TOTP nach RFC 6238): SHA-1, 30 Sekunden, 6 Ziffern.
 * Das sind die Standardwerte, die jede gängige App (Google Authenticator, Microsoft Authenticator,
 * 1Password, Bitwarden …) versteht.
 */

const PERIOD_SECONDS = 30;
const DIGITS = 6;
/** Erlaubte Abweichung in Zeitschritten (je 30 Sekunden), falls die Uhr des Handys etwas falsch geht. */
const WINDOW = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Neuer Schlüssel (160 Bit), Base32-kodiert wie in Authenticator-Apps üblich. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / PERIOD_SECONDS);
}

/** Code für einen Zeitschritt. */
export function totpCode(secret: string, step: number, digits = DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 15;
  const binary = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return binary.toString().padStart(digits, "0");
}

/**
 * Prüft einen Code. Gültig sind der aktuelle und der benachbarte Zeitschritt, aber nur, wenn er neuer ist
 * als der zuletzt verwendete: So lässt sich ein mitgelesener Code nicht ein zweites Mal benutzen.
 */
export function verifyTotp(
  secret: string,
  code: string,
  lastStep: number | null,
  now = Date.now(),
): { ok: true; step: number } | { ok: false } {
  const clean = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return { ok: false };
  const step = currentStep(now);
  for (let offset = -WINDOW; offset <= WINDOW; offset++) {
    const candidate = step + offset;
    if (lastStep !== null && candidate <= lastStep) continue;
    if (totpCode(secret, candidate) === clean) return { ok: true, step: candidate };
  }
  return { ok: false };
}

/** Adresse für den QR-Code, den die Authenticator-App scannt. */
export function totpUri(secret: string, account: string, issuer = "data-town"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(PERIOD_SECONDS) });
  return `otpauth://totp/${label}?${params}`;
}
