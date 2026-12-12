import type postgres from "postgres";
import type { Vault } from "../crypto/vault.js";
import type { Sql } from "../db/client.js";

/** Anbindung an den IdP des Kunden. Das Client-Secret liegt verschlüsselt in der Datenbank. */
export interface IdpConfig {
  displayName: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  requireAdminMfa: boolean;
}

/** Für Oberfläche und API: ohne Secret. */
export type PublicIdpConfig = Omit<IdpConfig, "clientSecret"> & { hasClientSecret: boolean };

interface IdpRow {
  display_name: string;
  issuer: string;
  client_id: string;
  client_secret_enc: string;
  scopes: string;
  require_admin_mfa: boolean;
}

type AnySql = Sql | postgres.TransactionSql;

export async function getIdpConfig(sql: AnySql, vault: Vault): Promise<IdpConfig | null> {
  const [row] = await sql<IdpRow[]>`select * from idp_config`;
  if (!row) return null;
  return {
    displayName: row.display_name,
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecret: vault.decrypt(row.client_secret_enc),
    scopes: row.scopes,
    requireAdminMfa: row.require_admin_mfa,
  };
}

export function toPublicIdpConfig(config: IdpConfig): PublicIdpConfig {
  const { clientSecret, ...rest } = config;
  return { ...rest, hasClientSecret: clientSecret.length > 0 };
}

export async function saveIdpConfig(sql: AnySql, vault: Vault, config: IdpConfig): Promise<void> {
  const secretEnc = vault.encrypt(config.clientSecret);
  await sql`
    insert into idp_config (singleton, display_name, issuer, client_id, client_secret_enc, scopes, require_admin_mfa, updated_at)
    values (true, ${config.displayName}, ${config.issuer}, ${config.clientId}, ${secretEnc}, ${config.scopes},
            ${config.requireAdminMfa}, now())
    on conflict (singleton) do update set
      display_name = excluded.display_name,
      issuer = excluded.issuer,
      client_id = excluded.client_id,
      client_secret_enc = excluded.client_secret_enc,
      scopes = excluded.scopes,
      require_admin_mfa = excluded.require_admin_mfa,
      updated_at = now()`;
}

/** Werte, die als Nachweis eines zweiten Faktors gelten (OIDC-Claim "amr", RFC 8176). */
const MFA_AMR_VALUES = new Set(["mfa", "otp", "hwk", "swk", "sms", "fpt", "face", "iris", "pop", "sc", "tel"]);

/**
 * Hat der IdP einen zweiten Faktor bestätigt? Microsoft Entra ID meldet z.B. "mfa", Authentik "mfa" oder "otp".
 * Ein reines Passwort ("pwd") zählt nicht.
 */
export function hasMfa(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  return amr.some((value) => typeof value === "string" && MFA_AMR_VALUES.has(value.toLowerCase()));
}
