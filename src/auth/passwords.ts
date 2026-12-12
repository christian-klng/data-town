import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Passwörter: gespeichert wird nur ein scrypt-Hash (in Node eingebaut, keine Zusatzbibliothek).
 * Format: "scrypt$<log2 N>$<r>$<p>$<salt base64url>$<hash base64url>". Die Parameter stehen im Hash,
 * damit sie später erhöht werden können, ohne bestehende Passwörter ungültig zu machen.
 */

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 200;

const LOG_N = 16; // N = 65536, braucht 64 MB Speicher je Prüfung
const R = 8;
const P = 1;
const KEY_LENGTH = 32;

function deriveKey(password: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  const N = 2 ** logN;
  const options: ScryptOptions = { N, r, p, maxmem: 256 * N * r * p };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, KEY_LENGTH, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** Prüft die Regeln für neue Passwörter. Liefert eine Meldung oder null. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Das Passwort muss mindestens ${PASSWORD_MIN_LENGTH} Zeichen lang sein.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Das Passwort darf höchstens ${PASSWORD_MAX_LENGTH} Zeichen lang sein.`;
  }
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt, LOG_N, R, P);
  return ["scrypt", LOG_N, R, P, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Hash für unbekannte Konten, damit die Antwortzeit nicht verrät, ob es ein Konto gibt. */
let dummyHash: Promise<string> | undefined;

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const hash = stored ?? (await (dummyHash ??= hashPassword("data-town-dummy-password")));
  const [scheme, logN, r, p, salt, expected] = hash.split("$");
  if (scheme !== "scrypt" || !logN || !r || !p || !salt || !expected) return false;
  const key = await deriveKey(password, Buffer.from(salt, "base64url"), Number(logN), Number(r), Number(p));
  const expectedKey = Buffer.from(expected, "base64url");
  return key.length === expectedKey.length && timingSafeEqual(key, expectedKey) && stored != null;
}
