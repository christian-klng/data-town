import type { CredentialAccess } from "../connectors/types.js";
import type { Vault } from "../crypto/vault.js";
import type { AnySql } from "../auth/users.js";

/**
 * Zugangs-Modul: verwahrt die Zugangsdaten jeder Quelle verschlüsselt im Tresor, erneuert kurzlebige Tokens bei
 * Bedarf und meldet Zugangsfehler an die Gesundheitsprüfung. Ein externer Zugangs-Helfer (z.B. Nango) ließe sich
 * später hier austauschen, ohne die Connectors zu ändern.
 */

export function encryptCredentials(vault: Vault, value: unknown): string {
  return vault.encrypt(JSON.stringify(value));
}

/** Kurzlebige Tokens (z.B. Installations-Tokens von GitHub) pro Prozess. Nie in der Datenbank. */
const tokenCache = new Map<string, { value: string; expiresAt: number }>();
/** Tokens so lange vor Ablauf erneuern. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;

export function credentialAccess(sql: AnySql, vault: Vault, sourceId: string): CredentialAccess {
  let loaded: unknown;
  return {
    async get<T>() {
      if (loaded === undefined) {
        const [row] = await sql<{ credentials_enc: string | null }[]>`
          select credentials_enc from sources where id = ${sourceId}`;
        if (!row?.credentials_enc) throw new Error("Für diese Quelle sind keine Zugangsdaten hinterlegt.");
        loaded = JSON.parse(vault.decrypt(row.credentials_enc));
      }
      return loaded as T;
    },
    async cached(key, fetcher) {
      const cacheKey = `${sourceId}:${key}`;
      const hit = tokenCache.get(cacheKey);
      if (hit && hit.expiresAt - RENEW_BEFORE_MS > Date.now()) return hit.value;
      const fresh = await fetcher();
      tokenCache.set(cacheKey, { value: fresh.value, expiresAt: fresh.expiresAt.getTime() });
      return fresh.value;
    },
  };
}

/** Verwirft zwischengespeicherte Tokens einer Quelle, z.B. nach neuen Zugangsdaten oder einem Zugangsfehler. */
export function forgetCachedTokens(sourceId: string): void {
  for (const key of tokenCache.keys()) if (key.startsWith(`${sourceId}:`)) tokenCache.delete(key);
}

/** Ein Zugangsfehler bei einer Anfrage: Quelle sofort auf 🔴, bis die nächste Prüfung etwas anderes ergibt. */
export async function reportAccessError(sql: AnySql, sourceId: string, message: string): Promise<void> {
  forgetCachedTokens(sourceId);
  const check = { id: "access", label: "Zugang", status: "red", message };
  await sql`
    update sources set health_status = 'red', health_checks = ${sql.json([check])}, health_checked_at = now()
    where id = ${sourceId}`;
}
