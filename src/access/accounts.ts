import type { AnySql } from "../auth/users.js";
import type { AccountAccess, SourceAccount } from "../connectors/types.js";
import type { Vault } from "../crypto/vault.js";

/**
 * Kontozuordnung (KONZEPT.md, Abschnitt 5): welches Konto eine Person in einer Quelle hat. In M4 das Postfach bei
 * Mail. Gemeinsame Konten (info@, rechnung@) haben keine Person. Geheimnisse (App-Passwörter bei Zugangsart C)
 * liegen verschlüsselt im Tresor, nie im Klartext.
 */

export type AccountCheck = "unknown" | "ok" | "invalid" | "missing";

export interface AccountRow {
  id: string;
  sourceId: string;
  userId: string | null;
  userLabel: string | null;
  login: string;
  origin: "auto" | "manual";
  state: "active" | "removed";
  hasSecret: boolean;
  secretSetAt: string | null;
  checkStatus: AccountCheck;
  checkMessage: string | null;
  checkedAt: string | null;
  createdAt: string;
}

interface Row {
  id: string;
  source_id: string;
  user_id: string | null;
  user_label: string | null;
  login: string;
  origin: "auto" | "manual";
  state: "active" | "removed";
  has_secret: boolean;
  secret_set_at: Date | null;
  check_status: AccountCheck;
  check_message: string | null;
  checked_at: Date | null;
  created_at: Date;
}

function toAccount(row: Row): AccountRow {
  return {
    id: row.id,
    sourceId: row.source_id,
    userId: row.user_id,
    userLabel: row.user_label,
    login: row.login,
    origin: row.origin,
    state: row.state,
    hasSecret: row.has_secret,
    secretSetAt: row.secret_set_at?.toISOString() ?? null,
    checkStatus: row.check_status,
    checkMessage: row.check_message,
    checkedAt: row.checked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

const SELECT = (sql: AnySql) => sql`
  select a.id, a.source_id, a.user_id, coalesce(u.display_name, u.email) as user_label, a.login, a.origin, a.state,
    a.secret_enc is not null as has_secret, a.secret_set_at, a.check_status, a.check_message, a.checked_at, a.created_at
  from source_accounts a left join users u on u.id = a.user_id`;

export async function listAccounts(
  sql: AnySql,
  filter: { sourceId?: string; userId?: string; includeRemoved?: boolean } = {},
): Promise<AccountRow[]> {
  const rows = await sql<Row[]>`
    ${SELECT(sql)}
    where (${filter.sourceId ?? null}::uuid is null or a.source_id = ${filter.sourceId ?? null}::uuid)
      and (${filter.userId ?? null}::uuid is null or a.user_id = ${filter.userId ?? null}::uuid)
      and (${filter.includeRemoved ?? false} or a.state = 'active')
    order by a.user_id is null, lower(a.login)`;
  return rows.map(toAccount);
}

export async function getAccount(sql: AnySql, id: string): Promise<AccountRow | null> {
  const [row] = await sql<Row[]>`${SELECT(sql)} where a.id = ${id}`;
  return row ? toAccount(row) : null;
}

/** Konto einer Person in einer Quelle, auch ein entferntes (damit es nicht automatisch neu entsteht). */
export async function accountOfUser(sql: AnySql, sourceId: string, userId: string): Promise<AccountRow | null> {
  const [row] = await sql<Row[]>`${SELECT(sql)} where a.source_id = ${sourceId} and a.user_id = ${userId}`;
  return row ? toAccount(row) : null;
}

/** Ist der Login in der Quelle schon vergeben (von jemand anderem)? */
export async function loginTaken(sql: AnySql, sourceId: string, login: string, exceptId?: string): Promise<boolean> {
  const [row] = await sql<{ id: string }[]>`
    select id from source_accounts
    where source_id = ${sourceId} and lower(login) = lower(${login.trim()}) and state = 'active'
      and (${exceptId ?? null}::uuid is null or id <> ${exceptId ?? null}::uuid)`;
  return Boolean(row);
}

/** Legt die Zuordnung einer Person an oder ändert sie (auch ein entferntes Konto wird so wieder aktiv). */
export async function upsertUserAccount(
  tx: AnySql,
  input: { sourceId: string; userId: string; login: string; origin: "auto" | "manual"; createdBy: string | null },
): Promise<{ id: string; previousLogin: string | null; previousState: string | null }> {
  const [before] = await tx<{ id: string; login: string; state: string }[]>`
    select id, login, state from source_accounts where source_id = ${input.sourceId} and user_id = ${input.userId} for update`;
  if (before) {
    const loginChanged = before.login.toLowerCase() !== input.login.trim().toLowerCase();
    await tx`
      update source_accounts set login = ${input.login.trim()}, origin = ${input.origin}, state = 'active', updated_at = now(),
        -- Ein anderes Postfach braucht ein neues Passwort; die alte Prüfung gilt nicht mehr.
        secret_enc = case when ${loginChanged} then null else secret_enc end,
        secret_set_at = case when ${loginChanged} then null else secret_set_at end,
        check_status = case when ${loginChanged} then 'unknown' else check_status end,
        check_message = case when ${loginChanged} then null else check_message end
      where id = ${before.id}`;
    return { id: before.id, previousLogin: before.login, previousState: before.state };
  }
  const [row] = await tx<{ id: string }[]>`
    insert into source_accounts (source_id, user_id, login, origin, created_by)
    values (${input.sourceId}, ${input.userId}, ${input.login.trim()}, ${input.origin}, ${input.createdBy})
    returning id`;
  return { id: row!.id, previousLogin: null, previousState: null };
}

/** Gemeinsames Konto (Postfach ohne Person), optional mit Passwort (Zugangsart C). */
export async function createSharedAccount(
  tx: AnySql,
  vault: Vault,
  input: { sourceId: string; login: string; secret: string | null; createdBy: string },
): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into source_accounts (source_id, user_id, login, origin, created_by, secret_enc, secret_set_at)
    values (${input.sourceId}, null, ${input.login.trim()}, 'manual', ${input.createdBy},
      ${input.secret ? vault.encrypt(input.secret) : null}, ${input.secret ? new Date() : null})
    returning id`;
  return row!.id;
}

/** Entfernt eine Zuordnung. Bei Personen bleibt die Zeile als „entfernt“, damit sie nicht automatisch wiederkommt. */
export async function removeAccount(tx: AnySql, account: Pick<AccountRow, "id" | "userId">): Promise<void> {
  if (account.userId) {
    await tx`
      update source_accounts set state = 'removed', secret_enc = null, secret_set_at = null, check_status = 'unknown',
        check_message = null, updated_at = now()
      where id = ${account.id}`;
  } else {
    await tx`delete from source_accounts where id = ${account.id}`;
  }
}

export async function setAccountSecret(tx: AnySql, vault: Vault, id: string, secret: string | null): Promise<void> {
  await tx`
    update source_accounts set secret_enc = ${secret ? vault.encrypt(secret) : null},
      secret_set_at = ${secret ? new Date() : null}, check_status = ${secret ? "ok" : "missing"},
      check_message = null, checked_at = now(), updated_at = now()
    where id = ${id}`;
}

export async function reportAccount(sql: AnySql, id: string, status: AccountCheck, message: string | null): Promise<void> {
  await sql`
    update source_accounts set check_status = ${status}, check_message = ${message}, checked_at = now()
    where id = ${id}`;
}

/** Für Connectors: Konten und Geheimnisse der Quelle. */
export function accountAccess(sql: AnySql, vault: Vault, sourceId: string): AccountAccess {
  return {
    async list(): Promise<SourceAccount[]> {
      const rows = await sql<{ id: string; user_id: string | null; login: string; has_secret: boolean }[]>`
        select a.id, a.user_id, a.login, a.secret_enc is not null as has_secret
        from source_accounts a left join users u on u.id = a.user_id
        where a.source_id = ${sourceId} and a.state = 'active' and (a.user_id is null or u.id is not null)
        order by a.user_id is null, lower(a.login)`;
      return rows.map((row) => ({ id: row.id, userId: row.user_id, login: row.login, hasSecret: row.has_secret }));
    },
    async secret(accountId: string): Promise<string | null> {
      const [row] = await sql<{ secret_enc: string | null }[]>`
        select secret_enc from source_accounts where id = ${accountId} and source_id = ${sourceId}`;
      return row?.secret_enc ? vault.decrypt(row.secret_enc) : null;
    },
    async report(accountId, status, message) {
      await sql`
        update source_accounts set check_status = ${status}, check_message = ${message}, checked_at = now()
        where id = ${accountId} and source_id = ${sourceId}`;
    },
  };
}
