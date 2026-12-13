import type { AnySql, Role, User } from "../auth/users.js";

/**
 * MCPs: persönliche Zugänge eines Mitarbeiters für seinen KI-Client, Adresse /mcp/<id>.
 *
 * Freigabe (KONZEPT.md, Abschnitt 3): Ein Admin darf die eigenen MCPs nicht freigeben, das tut ein anderer Admin.
 * Gibt es nur einen Admin, stimmt ein Prüfer zu. Gibt es auch keinen Prüfer, wird die Freigabe sichtbar
 * markiert und geloggt.
 */

export type McpTemplate = "read_only";
export type McpStatus = "pending" | "active" | "disabled";

export const TEMPLATE_LABELS: Record<McpTemplate, string> = { read_only: "Nur lesen" };

export interface Mcp {
  id: string;
  userId: string;
  userLabel: string;
  userEmail: string;
  name: string;
  template: McpTemplate;
  status: McpStatus;
  createdAt: string;
  approvedAt: string | null;
  approvedByLabel: string | null;
  approvedWithoutSecondPerson: boolean;
  connections: number;
  lastUsedAt: string | null;
}

interface McpRow {
  id: string;
  user_id: string;
  user_label: string;
  user_email: string;
  name: string;
  template: McpTemplate;
  status: McpStatus;
  created_at: Date;
  approved_at: Date | null;
  approved_by_label: string | null;
  approved_without_second_person: boolean;
  connections: number;
  last_used_at: Date | null;
}

function toMcp(row: McpRow): Mcp {
  return {
    id: row.id,
    userId: row.user_id,
    userLabel: row.user_label,
    userEmail: row.user_email,
    name: row.name,
    template: row.template,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    approvedAt: row.approved_at?.toISOString() ?? null,
    approvedByLabel: row.approved_by_label,
    approvedWithoutSecondPerson: row.approved_without_second_person,
    connections: row.connections,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

const MCP_SELECT = (sql: AnySql) => sql`
  select m.id, m.user_id, coalesce(u.display_name, u.email) as user_label, u.email as user_email, m.name, m.template,
    m.status, m.created_at, m.approved_at, coalesce(a.display_name, a.email) as approved_by_label,
    m.approved_without_second_person,
    (select count(*)::int from oauth_grants g where g.mcp_id = m.id and g.revoked_at is null) as connections,
    (select max(g.last_used_at) from oauth_grants g where g.mcp_id = m.id) as last_used_at
  from mcps m join users u on u.id = m.user_id left join users a on a.id = m.approved_by`;

export async function listMcps(sql: AnySql, filter: { userId?: string } = {}): Promise<Mcp[]> {
  const rows = await sql<McpRow[]>`
    ${MCP_SELECT(sql)}
    where (${filter.userId ?? null}::uuid is null or m.user_id = ${filter.userId ?? null}::uuid)
    order by lower(coalesce(u.display_name, u.email)), lower(m.name)`;
  return rows.map(toMcp);
}

export async function getMcp(sql: AnySql, id: string): Promise<Mcp | null> {
  const [row] = await sql<McpRow[]>`${MCP_SELECT(sql)} where m.id = ${id}`;
  return row ? toMcp(row) : null;
}

/** Wer außer dem Inhaber könnte freigeben? */
async function secondPersons(sql: AnySql, ownerId: string): Promise<{ admins: number; pruefer: number }> {
  const [row] = await sql<{ admins: number; pruefer: number }[]>`
    select count(*) filter (where role = 'admin')::int as admins, count(*) filter (where role = 'pruefer')::int as pruefer
    from users where active and id <> ${ownerId} and password_hash is not null`;
  return row ?? { admins: 0, pruefer: 0 };
}

export type ActivationOutcome =
  | { status: "active"; approvedBy: string; withoutSecondPerson: boolean }
  | { status: "pending" };

/**
 * Was passiert, wenn `actor` den MCP von `ownerId` anlegt oder wieder einschaltet:
 * - für jemand anderen: sofort aktiv, freigegeben durch actor,
 * - für sich selbst: wartet auf eine zweite Person; gibt es keine, aktiv mit Markierung.
 */
export async function activationFor(sql: AnySql, actor: User, ownerId: string): Promise<ActivationOutcome> {
  if (actor.id !== ownerId) return { status: "active", approvedBy: actor.id, withoutSecondPerson: false };
  const others = await secondPersons(sql, ownerId);
  if (others.admins > 0 || others.pruefer > 0) return { status: "pending" };
  return { status: "active", approvedBy: actor.id, withoutSecondPerson: true };
}

/** Darf `actor` den wartenden MCP freigeben? Liefert sonst den Grund. */
export async function approvalDenied(sql: AnySql, actor: User, mcp: Mcp): Promise<string | null> {
  if (mcp.status !== "pending") return "Dieser MCP wartet nicht auf eine Freigabe.";
  if (actor.id === mcp.userId) return "Den eigenen MCP gibt eine zweite Person frei.";
  if (actor.role === "admin") return null;
  if (actor.role === "pruefer") {
    const others = await secondPersons(sql, mcp.userId);
    if (others.admins > 0) return "Solange es einen weiteren Admin gibt, gibt dieser den MCP frei.";
    return null;
  }
  return "Dafür fehlt die Berechtigung.";
}

export async function createMcp(
  tx: AnySql,
  input: { userId: string; name: string; template: McpTemplate; createdBy: string; activation: ActivationOutcome },
): Promise<string> {
  const active = input.activation.status === "active" ? input.activation : null;
  const [row] = await tx<{ id: string }[]>`
    insert into mcps (user_id, name, template, status, created_by, approved_by, approved_at, approved_without_second_person)
    values (${input.userId}, ${input.name}, ${input.template}, ${input.activation.status}, ${input.createdBy},
      ${active?.approvedBy ?? null}, ${active ? new Date() : null}, ${active?.withoutSecondPerson ?? false})
    returning id`;
  return row!.id;
}

export async function setMcpStatus(tx: AnySql, id: string, activation: ActivationOutcome | { status: "disabled" }): Promise<void> {
  if (activation.status === "active") {
    await tx`
      update mcps set status = 'active', approved_by = ${activation.approvedBy}, approved_at = now(),
        approved_without_second_person = ${activation.withoutSecondPerson}
      where id = ${id}`;
  } else {
    await tx`update mcps set status = ${activation.status} where id = ${id}`;
  }
}

/** Rollen, die MCPs verwalten bzw. einsehen. */
export const MCP_ADMIN_ROLES: readonly Role[] = ["admin"];
export const MCP_READ_ROLES: readonly Role[] = ["admin", "pruefer"];
