import { normalizeCode, randomToken, readableCode, sha256Hex } from "../crypto/tokens.js";
import type { Vault } from "../crypto/vault.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { generateTotpSecret, totpUri, verifyTotp } from "./totp.js";
import { getUserRow, getUserRowByEmail, toUser, type AnySql, type Role, type User, type UserRow } from "./users.js";

/**
 * Eigene Konten: anlegen, Einladungs- und Rücksetz-Links, Passwort-Login mit Sperre, zweiter Faktor.
 * Keine HTTP-Details hier, die stehen in src/web/routes.
 */

export const MAX_FAILED_LOGINS = 10;
export const LOCK_MINUTES = 15;
export const LINK_DAYS = 7;
const CHALLENGE_MINUTES = 10;
const RECOVERY_CODE_COUNT = 10;

// ---- Konten und Links -------------------------------------------------------------------------------------

export class AccountError extends Error {
  constructor(
    readonly code: "email_taken",
    message: string,
  ) {
    super(message);
  }
}

export async function createUser(
  sql: AnySql,
  input: { email: string; displayName: string | null; role: Role },
): Promise<User> {
  if (await getUserRowByEmail(sql, input.email)) {
    throw new AccountError("email_taken", "Diese E-Mail-Adresse ist schon vergeben.");
  }
  const [row] = await sql<UserRow[]>`
    insert into users (email, display_name, role)
    values (${input.email.trim()}, ${input.displayName?.trim() || null}, ${input.role})
    returning *`;
  return toUser(row!);
}

export type LinkPurpose = "invite" | "reset";

/** Neuer Link für einen Nutzer. Ältere Links desselben Nutzers werden ungültig. */
export async function createUserLink(sql: AnySql, userId: string, purpose: LinkPurpose): Promise<string> {
  const token = randomToken();
  await sql`delete from user_links where user_id = ${userId}`;
  await sql`
    insert into user_links (token_hash, user_id, purpose, expires_at)
    values (${sha256Hex(token)}, ${userId}, ${purpose}, now() + make_interval(days => ${LINK_DAYS}))`;
  return token;
}

export async function getUserLink(
  sql: AnySql,
  token: string,
): Promise<{ user: User; purpose: LinkPurpose; expiresAt: string } | null> {
  const [row] = await sql<(UserRow & { purpose: LinkPurpose; link_expires_at: Date })[]>`
    select u.*, l.purpose, l.expires_at as link_expires_at
    from user_links l join users u on u.id = l.user_id
    where l.token_hash = ${sha256Hex(token)} and l.expires_at > now() and u.active`;
  return row ? { user: toUser(row), purpose: row.purpose, expiresAt: row.link_expires_at.toISOString() } : null;
}

/** Setzt das Passwort über einen Link. Der Link gilt danach nicht mehr. */
export async function setPasswordWithLink(
  sql: AnySql,
  token: string,
  password: string,
): Promise<{ user: User; purpose: LinkPurpose } | null> {
  const link = await getUserLink(sql, token);
  if (!link) return null;
  const hash = await hashPassword(password);
  await sql`delete from user_links where token_hash = ${sha256Hex(token)}`;
  await sql`
    update users set password_hash = ${hash}, password_changed_at = now(), failed_logins = 0, locked_until = null
    where id = ${link.user.id}`;
  return { user: link.user, purpose: link.purpose };
}

/**
 * Setzt ein Konto zurück: Passwort, zweiter Faktor und Wiederherstellungscodes weg, alle Sitzungen beendet.
 * Danach braucht die Person einen neuen Link.
 */
export async function resetAccount(sql: AnySql, userId: string): Promise<void> {
  await sql`
    update users set password_hash = null, password_changed_at = null, totp_secret_enc = null,
      totp_pending_enc = null, totp_enabled_at = null, totp_last_step = null, failed_logins = 0, locked_until = null
    where id = ${userId}`;
  await sql`delete from recovery_codes where user_id = ${userId}`;
  await sql`delete from sessions where user_id = ${userId}`;
  await sql`delete from login_challenges where user_id = ${userId}`;
}

export async function changePassword(sql: AnySql, userId: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  await sql`update users set password_hash = ${hash}, password_changed_at = now() where id = ${userId}`;
}

// ---- Passwort-Login mit Sperre ------------------------------------------------------------------------------

export type PasswordLogin =
  | { ok: true; user: User }
  | { ok: false; reason: "invalid" | "locked" | "inactive"; user: User | null };

export async function checkPasswordLogin(sql: AnySql, email: string, password: string): Promise<PasswordLogin> {
  const row = await getUserRowByEmail(sql, email);
  if (row?.locked_until && row.locked_until > new Date()) {
    return { ok: false, reason: "locked", user: toUser(row) };
  }
  const valid = await verifyPassword(password, row?.password_hash);
  if (!row || !valid) {
    if (row) await registerFailedLogin(sql, row.id);
    return { ok: false, reason: "invalid", user: row ? toUser(row) : null };
  }
  if (!row.active) return { ok: false, reason: "inactive", user: toUser(row) };
  return { ok: true, user: toUser(row) };
}

/** Zählt einen Fehlversuch. Nach zu vielen wird das Konto für eine Weile gesperrt. Liefert true bei Sperre. */
export async function registerFailedLogin(sql: AnySql, userId: string): Promise<boolean> {
  const [row] = await sql<{ locked: boolean }[]>`
    update users set
      failed_logins = case when failed_logins + 1 >= ${MAX_FAILED_LOGINS} then 0 else failed_logins + 1 end,
      locked_until = case when failed_logins + 1 >= ${MAX_FAILED_LOGINS}
        then now() + make_interval(mins => ${LOCK_MINUTES}) else locked_until end
    where id = ${userId}
    returning coalesce(locked_until > now(), false) as locked`;
  return row?.locked === true;
}

export async function registerSuccessfulLogin(sql: AnySql, userId: string): Promise<void> {
  await sql`update users set failed_logins = 0, locked_until = null, last_login_at = now() where id = ${userId}`;
}

// ---- Zwischenschritt zwischen Passwort und zweitem Faktor ---------------------------------------------------

export type ChallengePurpose = "totp" | "totp_setup";

export interface Challenge {
  userId: string;
  purpose: ChallengePurpose;
  setup: boolean;
}

export async function createChallenge(
  sql: AnySql,
  input: { userId: string; purpose: ChallengePurpose; setup?: boolean },
): Promise<string> {
  const token = randomToken();
  await sql`delete from login_challenges where user_id = ${input.userId} or expires_at < now()`;
  await sql`
    insert into login_challenges (token_hash, user_id, purpose, setup, expires_at)
    values (${sha256Hex(token)}, ${input.userId}, ${input.purpose}, ${input.setup ?? false},
      now() + make_interval(mins => ${CHALLENGE_MINUTES}))`;
  return token;
}

export async function getChallenge(sql: AnySql, token: string | undefined): Promise<Challenge | null> {
  if (!token) return null;
  const [row] = await sql<{ user_id: string; purpose: ChallengePurpose; setup: boolean }[]>`
    select c.user_id, c.purpose, c.setup from login_challenges c join users u on u.id = c.user_id
    where c.token_hash = ${sha256Hex(token)} and c.expires_at > now() and u.active`;
  return row ? { userId: row.user_id, purpose: row.purpose, setup: row.setup } : null;
}

export async function deleteChallenge(sql: AnySql, token: string | undefined): Promise<void> {
  if (token) await sql`delete from login_challenges where token_hash = ${sha256Hex(token)}`;
}

// ---- Zweiter Faktor --------------------------------------------------------------------------------------

/** Beginnt die Einrichtung: neuer Schlüssel, noch nicht aktiv. Liefert Schlüssel und Adresse für den QR-Code. */
export async function startTotpSetup(
  sql: AnySql,
  vault: Vault,
  userId: string,
): Promise<{ secret: string; uri: string }> {
  const row = await getUserRow(sql, userId);
  if (!row) throw new Error("Nutzer nicht gefunden");
  const secret = generateTotpSecret();
  await sql`update users set totp_pending_enc = ${vault.encrypt(secret)} where id = ${userId}`;
  return { secret, uri: totpUri(secret, row.email) };
}

/** Bestätigt die Einrichtung mit einem Code aus der App. Liefert die neuen Wiederherstellungscodes. */
export async function confirmTotpSetup(
  sql: AnySql,
  vault: Vault,
  userId: string,
  code: string,
): Promise<string[] | null> {
  const row = await getUserRow(sql, userId);
  if (!row?.totp_pending_enc) return null;
  const secret = vault.decrypt(row.totp_pending_enc);
  const check = verifyTotp(secret, code, null);
  if (!check.ok) return null;
  await sql`
    update users set totp_secret_enc = totp_pending_enc, totp_pending_enc = null, totp_enabled_at = now(),
      totp_last_step = ${check.step}
    where id = ${userId}`;
  return replaceRecoveryCodes(sql, userId);
}

export async function disableTotp(sql: AnySql, userId: string): Promise<void> {
  await sql`
    update users set totp_secret_enc = null, totp_pending_enc = null, totp_enabled_at = null, totp_last_step = null
    where id = ${userId}`;
  await sql`delete from recovery_codes where user_id = ${userId}`;
}

/** Neue Wiederherstellungscodes, die alten werden ungültig. Die Codes gibt es nur dieses eine Mal im Klartext. */
export async function replaceRecoveryCodes(sql: AnySql, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => readableCode(2, 5));
  await sql`delete from recovery_codes where user_id = ${userId}`;
  await sql`
    insert into recovery_codes ${sql(codes.map((code) => ({ user_id: userId, code_hash: sha256Hex(normalizeCode(code)) })))}`;
  return codes;
}

export async function countRecoveryCodes(sql: AnySql, userId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`select count(*)::int as count from recovery_codes where user_id = ${userId}`;
  return row?.count ?? 0;
}

/**
 * Prüft den zweiten Faktor: 6-stelliger Code aus der App oder ein Wiederherstellungscode (der danach verfällt).
 */
export async function verifySecondFactor(
  sql: AnySql,
  vault: Vault,
  userId: string,
  code: string,
): Promise<{ ok: true; method: "totp" | "recovery" } | { ok: false }> {
  const row = await getUserRow(sql, userId);
  if (!row?.totp_secret_enc) return { ok: false };

  if (/^\s*\d{3}\s?\d{3}\s*$/.test(code)) {
    const lastStep = row.totp_last_step === null ? null : Number(row.totp_last_step);
    const check = verifyTotp(vault.decrypt(row.totp_secret_enc), code, lastStep);
    if (!check.ok) return { ok: false };
    // Bedingung im Update: Zwei gleichzeitige Anmeldungen mit demselben Code gelingen nicht beide.
    const updated = await sql`
      update users set totp_last_step = ${check.step}
      where id = ${userId} and (totp_last_step is null or totp_last_step < ${check.step})`;
    return updated.count === 1 ? { ok: true, method: "totp" } : { ok: false };
  }

  const deleted = await sql`
    delete from recovery_codes where user_id = ${userId} and code_hash = ${sha256Hex(normalizeCode(code))}`;
  return deleted.count === 1 ? { ok: true, method: "recovery" } : { ok: false };
}
