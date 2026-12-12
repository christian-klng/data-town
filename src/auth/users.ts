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
  issuer: string;
  subject: string;
  email: string | null;
  displayName: string | null;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface UserRow {
  id: string;
  issuer: string;
  subject: string;
  email: string | null;
  display_name: string | null;
  role: Role;
  active: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    issuer: row.issuer,
    subject: row.subject,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    active: row.active,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
  };
}

/** Name für Anzeige und Audit-Log. */
export function userLabel(user: Pick<User, "displayName" | "email" | "subject">): string {
  return user.displayName || user.email || user.subject;
}

type AnySql = Sql | postgres.TransactionSql;

export async function listUsers(sql: AnySql): Promise<User[]> {
  const rows = await sql<UserRow[]>`select * from users order by role, lower(coalesce(display_name, email, subject))`;
  return rows.map(toUser);
}

export async function getUser(sql: AnySql, id: string): Promise<User | null> {
  const [row] = await sql<UserRow[]>`select * from users where id = ${id}`;
  return row ? toUser(row) : null;
}

export async function countActiveAdmins(sql: AnySql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from users where role = 'admin' and active`;
  return row?.count ?? 0;
}
