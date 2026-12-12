import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Tresor: verschlüsselt einzelne Geheimnisse (z.B. Schlüssel für den zweiten Faktor, später Zugänge zu Datenquellen)
 * mit AES-256-GCM. Der Schlüssel wird aus DATA_TOWN_MASTER_KEY abgeleitet und liegt nie in der Datenbank.
 *
 * Format: v1:<iv>:<tag>:<ciphertext>, jeweils base64url. Die Versionsnummer erlaubt später einen Schlüsselwechsel.
 */
export interface Vault {
  encrypt(plaintext: string): string;
  decrypt(encrypted: string): string;
}

const VERSION = "v1";

export function createVault(masterKey: string): Vault {
  if (masterKey.length < 32) throw new Error("Der Hauptschlüssel muss mindestens 32 Zeichen lang sein.");
  const key = Buffer.from(hkdfSync("sha256", masterKey, "data-town", "vault-v1", 32));

  return {
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(
        ":",
      );
    },
    decrypt(encrypted) {
      const [version, iv, tag, ciphertext] = encrypted.split(":");
      if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
        throw new Error("Unbekanntes Format im Tresor.");
      }
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      try {
        return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString(
          "utf8",
        );
      } catch {
        throw new Error("Tresor-Eintrag lässt sich nicht entschlüsseln. Wurde der Hauptschlüssel geändert?");
      }
    },
  };
}
