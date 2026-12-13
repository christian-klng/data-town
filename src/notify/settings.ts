import type { AnySql } from "../auth/users.js";
import type { Vault } from "../crypto/vault.js";

/**
 * Benachrichtigungen (KONZEPT.md, Abschnitt 9): E-Mail über den SMTP-Server des Kunden, SMS über einen Anbieter
 * (in M5 seven.io), Sammeladresse. Passwort und API-Schlüssel liegen verschlüsselt im Tresor.
 */

export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string | null;
  password: string | null;
  fromAddress: string;
  fromName: string;
}

export interface SmsConfig {
  provider: "seven";
  apiKey: string;
  sender: string;
}

/** Was Oberfläche und Schnittstelle sehen: nie Passwort oder API-Schlüssel. */
export interface NotificationView {
  email: {
    configured: boolean;
    host: string | null;
    port: number | null;
    security: SmtpSecurity | null;
    user: string | null;
    hasPassword: boolean;
    fromAddress: string | null;
    fromName: string;
    checkedAt: string | null;
  };
  sms: {
    configured: boolean;
    provider: "seven" | null;
    sender: string;
    checkedAt: string | null;
  };
  collectAddress: string | null;
  updatedAt: string;
  updatedByLabel: string | null;
}

interface SettingsRow {
  smtp_host: string | null;
  smtp_port: number | null;
  smtp_security: SmtpSecurity | null;
  smtp_user: string | null;
  smtp_password_enc: string | null;
  smtp_from_address: string | null;
  smtp_from_name: string;
  smtp_checked_at: Date | null;
  sms_provider: "seven" | null;
  sms_api_key_enc: string | null;
  sms_sender: string;
  sms_checked_at: Date | null;
  collect_address: string | null;
  updated_at: Date;
  updated_by_label: string | null;
}

async function row(sql: AnySql): Promise<SettingsRow> {
  const [found] = await sql<SettingsRow[]>`
    select n.*, coalesce(u.display_name, u.email) as updated_by_label
    from notification_settings n left join users u on u.id = n.updated_by`;
  if (!found) throw new Error("Die Einstellungen für Benachrichtigungen fehlen in der Datenbank.");
  return found;
}

export async function getNotificationView(sql: AnySql): Promise<NotificationView> {
  const r = await row(sql);
  return {
    email: {
      configured: r.smtp_host !== null,
      host: r.smtp_host,
      port: r.smtp_port,
      security: r.smtp_security,
      user: r.smtp_user,
      hasPassword: r.smtp_password_enc !== null,
      fromAddress: r.smtp_from_address,
      fromName: r.smtp_from_name,
      checkedAt: r.smtp_checked_at?.toISOString() ?? null,
    },
    sms: {
      configured: r.sms_provider !== null && r.sms_api_key_enc !== null,
      provider: r.sms_provider,
      sender: r.sms_sender,
      checkedAt: r.sms_checked_at?.toISOString() ?? null,
    },
    collectAddress: r.collect_address,
    updatedAt: r.updated_at.toISOString(),
    updatedByLabel: r.updated_by_label,
  };
}

/** SMTP-Zugang mit entschlüsseltem Passwort, oder null, wenn kein E-Mail-Versand eingerichtet ist. */
export async function getSmtpConfig(sql: AnySql, vault: Vault): Promise<SmtpConfig | null> {
  const r = await row(sql);
  if (!r.smtp_host || !r.smtp_port || !r.smtp_security || !r.smtp_from_address) return null;
  return {
    host: r.smtp_host,
    port: r.smtp_port,
    security: r.smtp_security,
    user: r.smtp_user,
    password: r.smtp_password_enc ? vault.decrypt(r.smtp_password_enc) : null,
    fromAddress: r.smtp_from_address,
    fromName: r.smtp_from_name,
  };
}

/** Vorhandenes Passwort, damit es beim Ändern anderer Felder nicht neu eingegeben werden muss. */
export async function storedSmtpPassword(sql: AnySql, vault: Vault): Promise<string | null> {
  const r = await row(sql);
  return r.smtp_password_enc ? vault.decrypt(r.smtp_password_enc) : null;
}

export async function saveSmtpConfig(tx: AnySql, vault: Vault, config: SmtpConfig | null, userId: string | null): Promise<void> {
  if (!config) {
    await tx`
      update notification_settings set smtp_host = null, smtp_port = null, smtp_security = null, smtp_user = null,
        smtp_password_enc = null, smtp_from_address = null, smtp_checked_at = null, updated_at = now(), updated_by = ${userId}`;
    return;
  }
  await tx`
    update notification_settings set smtp_host = ${config.host}, smtp_port = ${config.port}, smtp_security = ${config.security},
      smtp_user = ${config.user}, smtp_password_enc = ${config.password ? vault.encrypt(config.password) : null},
      smtp_from_address = ${config.fromAddress}, smtp_from_name = ${config.fromName}, smtp_checked_at = now(),
      updated_at = now(), updated_by = ${userId}`;
}

export async function getSmsConfig(sql: AnySql, vault: Vault): Promise<SmsConfig | null> {
  const r = await row(sql);
  if (!r.sms_provider || !r.sms_api_key_enc) return null;
  return { provider: r.sms_provider, apiKey: vault.decrypt(r.sms_api_key_enc), sender: r.sms_sender };
}

export async function storedSmsKey(sql: AnySql, vault: Vault): Promise<string | null> {
  const r = await row(sql);
  return r.sms_api_key_enc ? vault.decrypt(r.sms_api_key_enc) : null;
}

export async function saveSmsConfig(tx: AnySql, vault: Vault, config: SmsConfig | null, userId: string): Promise<void> {
  if (!config) {
    await tx`
      update notification_settings set sms_provider = null, sms_api_key_enc = null, sms_checked_at = null,
        updated_at = now(), updated_by = ${userId}`;
    return;
  }
  await tx`
    update notification_settings set sms_provider = ${config.provider}, sms_api_key_enc = ${vault.encrypt(config.apiKey)},
      sms_sender = ${config.sender}, sms_checked_at = now(), updated_at = now(), updated_by = ${userId}`;
}

export async function saveCollectAddress(tx: AnySql, address: string | null, userId: string): Promise<void> {
  await tx`update notification_settings set collect_address = ${address}, updated_at = now(), updated_by = ${userId}`;
}
