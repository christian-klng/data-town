import type { Sql } from "../db/client.js";
import { randomToken, sha256Hex } from "../crypto/tokens.js";
import { toUser, type User, type UserRow } from "./users.js";

/** Ohne Aktivität läuft eine Sitzung nach dieser Zeit ab, unabhängig von der Höchstdauer. */
const IDLE_MINUTES = 120;

export interface Session {
  user: User;
  mfa: boolean;
  expiresAt: string;
}

export async function createSession(
  sql: Sql,
  input: { userId: string; mfa: boolean; hours: number },
): Promise<string> {
  const token = randomToken();
  await sql`
    insert into sessions (token_hash, user_id, mfa, expires_at)
    values (${sha256Hex(token)}, ${input.userId}, ${input.mfa}, now() + make_interval(hours => ${input.hours}))`;
  return token;
}

/** Liefert die Sitzung nur, wenn sie gültig ist und der Nutzer aktiv. Verlängert die Leerlaufzeit. */
export async function getSession(sql: Sql, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const rows = await sql<(UserRow & { mfa: boolean; expires_at: Date })[]>`
    update sessions s set last_seen_at = now()
    from users u
    where s.token_hash = ${sha256Hex(token)}
      and u.id = s.user_id
      and u.active
      and s.expires_at > now()
      and s.last_seen_at > now() - make_interval(mins => ${IDLE_MINUTES})
    returning u.*, s.mfa, s.expires_at`;
  const row = rows[0];
  if (!row) return null;
  return { user: toUser(row), mfa: row.mfa, expiresAt: row.expires_at.toISOString() };
}

export async function deleteSession(sql: Sql, token: string | undefined): Promise<void> {
  if (!token) return;
  await sql`delete from sessions where token_hash = ${sha256Hex(token)}`;
}

export async function deleteUserSessions(sql: Sql, userId: string): Promise<void> {
  await sql`delete from sessions where user_id = ${userId}`;
}

export async function purgeExpiredSessions(sql: Sql): Promise<void> {
  await sql`
    delete from sessions
    where expires_at < now() or last_seen_at < now() - make_interval(mins => ${IDLE_MINUTES})`;
}
