import type postgres from "postgres";
import type { Sql } from "../db/client.js";

export type Role = "admin" | "pruefer" | "mitarbeiter";
export const ROLES: readonly Role[] = ["admin", "pruefer", "mitarbeiter"];

export const ROLE_LABELS: Record<Role, string> = {
  admin: "Admin",
  pruefer: "Prüfer",
  mitarbeiter: "Mitarbeiter",
};

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  /** Passwort gesetzt. Ohne Passwort ist die Einladung noch offen (oder das Konto wurde zurückgesetzt). */
  hasPassword: boolean;
  totpEnabled: boolean;
  lockedUntil: string | null;
}

export interface UserRow {
  id: string;
  email: string;
  display_name: string | null;
  role: Role;
  active: boolean;
  created_at: Date;
  last_login_at: Date | null;
  password_hash: string | null;
  totp_secret_enc: string | null;
  totp_pending_enc: string | null;
  totp_enabled_at: Date | null;
  totp_last_step: string | number | null;
  failed_logins: number;
  locked_until: Date | null;
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    active: row.active,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
    hasPassword: row.password_hash !== null,
    totpEnabled: row.totp_secret_enc !== null,
    lockedUntil: row.locked_until && row.locked_until > new Date() ? row.locked_until.toISOString() : null,
  };
}

/** Name für Anzeige und Audit-Log. */
export function userLabel(user: Pick<User, "displayName" | "email">): string {
  return user.displayName || user.email;
}

export type AnySql = Sql | postgres.TransactionSql;

export async function listUsers(sql: AnySql): Promise<User[]> {
  const rows = await sql<UserRow[]>`select * from users order by role, lower(coalesce(display_name, email))`;
  return rows.map(toUser);
}

export async function getUserRow(sql: AnySql, id: string): Promise<UserRow | null> {
  const [row] = await sql<UserRow[]>`select * from users where id = ${id}`;
  return row ?? null;
}

export async function getUser(sql: AnySql, id: string): Promise<User | null> {
  const row = await getUserRow(sql, id);
  return row ? toUser(row) : null;
}

export async function getUserRowByEmail(sql: AnySql, email: string): Promise<UserRow | null> {
  const [row] = await sql<UserRow[]>`select * from users where lower(email) = lower(${email.trim()})`;
  return row ?? null;
}

export async function countActiveAdmins(sql: AnySql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from users where role = 'admin' and active`;
  return row?.count ?? 0;
}
