import type { CredentialAccess, OAuthProvider } from "../connectors/types.js";
import type { Vault } from "../crypto/vault.js";
import type { AnySql } from "../auth/users.js";
import { needsRefresh, refreshCredentials, type OAuthCredentials } from "./oauth.js";

/**
 * Zugangs-Modul: verwahrt die Zugangsdaten jeder Quelle verschlüsselt im Tresor, erneuert kurzlebige Tokens bei
 * Bedarf und meldet Zugangsfehler an die Gesundheitsprüfung. OAuth-Tokens erneuert es selbst (KONZEPT.md, Abschnitt 5).
 */

export function encryptCredentials(vault: Vault, value: unknown): string {
  return vault.encrypt(JSON.stringify(value));
}

/** Kurzlebige Tokens (z.B. Installations-Tokens von GitHub) pro Prozess. Nie in der Datenbank. */
const tokenCache = new Map<string, { value: string; expiresAt: number }>();
/** Tokens so lange vor Ablauf erneuern. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;

/** OAuth einer Quelle: Anbieter und Konfiguration der Quelle (z.B. Tenant). */
export interface SourceOAuth {
  provider: OAuthProvider;
  config: Record<string, unknown>;
  fetch: typeof fetch;
}

export function credentialAccess(sql: AnySql, vault: Vault, sourceId: string, oauth?: SourceOAuth): CredentialAccess {
  let loaded: unknown;
  const get = async <T>(): Promise<T> => {
    if (loaded === undefined) {
      const [row] = await sql<{ credentials_enc: string | null }[]>`
        select credentials_enc from sources where id = ${sourceId}`;
      if (!row?.credentials_enc) throw new Error("Für diese Quelle sind keine Zugangsdaten hinterlegt.");
      loaded = JSON.parse(vault.decrypt(row.credentials_enc));
    }
    return loaded as T;
  };
  return {
    get,
    async cached(key, fetcher) {
      const cacheKey = `${sourceId}:${key}`;
      const hit = tokenCache.get(cacheKey);
      if (hit && hit.expiresAt - RENEW_BEFORE_MS > Date.now()) return hit.value;
      const fresh = await fetcher();
      tokenCache.set(cacheKey, { value: fresh.value, expiresAt: fresh.expiresAt.getTime() });
      return fresh.value;
    },
    async accessToken() {
      if (!oauth) throw new Error("Diese Quelle meldet sich nicht per OAuth an.");
      const current = await get<OAuthCredentials>();
      if (!needsRefresh(current)) return current.accessToken;
      const fresh = await refreshSerialized(sql, vault, sourceId, oauth);
      loaded = fresh;
      return fresh.accessToken;
    },
  };
}

/**
 * Erneuert die OAuth-Tokens einer Quelle, nacheinander über alle Prozesse (web und worker): Manche Anbieter nehmen ein
 * Refresh-Token nur einmal an und widerrufen bei einer Wiederholung die ganze Anmeldung. Unter der Sperre wird der
 * Stand neu gelesen; hat ein anderer Prozess schon erneuert, gilt dessen Token.
 */
async function refreshSerialized(sql: AnySql, vault: Vault, sourceId: string, oauth: SourceOAuth): Promise<OAuthCredentials> {
  const run = async (tx: AnySql) => {
    await tx`select pg_advisory_xact_lock(hashtext(${`oauth:${sourceId}`}))`;
    const [row] = await tx<{ credentials_enc: string | null }[]>`select credentials_enc from sources where id = ${sourceId}`;
    if (!row?.credentials_enc) throw new Error("Für diese Quelle sind keine Zugangsdaten hinterlegt.");
    const current = JSON.parse(vault.decrypt(row.credentials_enc)) as OAuthCredentials;
    if (!needsRefresh(current)) return current;
    const fresh = await refreshCredentials(oauth.fetch, oauth.provider, oauth.config, current);
    await tx`update sources set credentials_enc = ${encryptCredentials(vault, fresh)} where id = ${sourceId}`;
    return fresh;
  };
  return "begin" in sql ? (sql as unknown as { begin: <T>(fn: (tx: AnySql) => Promise<T>) => Promise<T> }).begin(run) : run(sql);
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
