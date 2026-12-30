import { ALARM_RULE_LABELS, type AlarmOverrides, type AlarmRuleId } from "../alarms/rules.js";
import type { AnySql, Role, User } from "../auth/users.js";
import type { AreaLevel } from "./limits.js";

/**
 * MCPs: persönliche Zugänge eines Mitarbeiters für seinen KI-Client, Adresse /mcp/<id>.
 *
 * Freigabe (KONZEPT.md, Abschnitt 3): Ein Admin darf die eigenen MCPs nicht freigeben, das tut ein anderer Admin.
 * Gibt es nur einen Admin, stimmt ein Prüfer zu. Gibt es auch keinen Prüfer, wird die Freigabe sichtbar
 * markiert und geloggt.
 */

export type McpTemplate = "read_only" | "read_draft" | "read_draft_execute" | "custom";
export type McpStatus = "pending" | "active" | "disabled";

export const TEMPLATES: readonly McpTemplate[] = ["read_only", "read_draft", "read_draft_execute", "custom"];
export const TEMPLATE_LABELS: Record<McpTemplate, string> = {
  read_only: "Nur lesen",
  read_draft: "Lesen + Entwürfe",
  read_draft_execute: "Lesen + Entwürfe + Ausführen",
  custom: "Benutzerdefiniert",
};

/**
 * Wie ein MCP einschränkt: Vorlage (welche Aktionen), Quellen (null = alle Quellen der Person) und Bereiche
 * (Stufe pro Objekt, gilt nach unten; leer = alles, was die Person darf).
 */
export interface McpScope {
  template: McpTemplate;
  /** Nur bei „Benutzerdefiniert“: Aktionen pro Quelle als "<sourceId>:<action>". */
  customActions: string[];
  sourceIds: string[] | null;
  objectLevels: Record<string, AreaLevel>;
}

/** Älteren wartenden Änderungen fehlt objectLevels. */
export function normalizeScope(scope: Partial<McpScope> & Pick<McpScope, "template">): McpScope {
  return {
    template: scope.template,
    customActions: scope.customActions ?? [],
    sourceIds: scope.sourceIds ?? null,
    objectLevels: scope.objectLevels ?? {},
  };
}

/** Arbeitszeit eines MCP, zusätzlich zur globalen: Wochentage (1 = Montag) und Uhrzeit. */
export interface WorkingHours {
  days: number[];
  start: string;
  end: string;
}

/** Abweichungen eines MCP von den globalen Sperrregeln, nur strenger. null = global. */
export interface McpRules {
  maxRecords: number | null;
  maxWritesPerHour: number | null;
  workingHours: WorkingHours | null;
  /** Nur aus diesen Adressen oder Netzen erreichbar, leer = von überall. Eine globale Einstellung gibt es nicht. */
  allowedNetworks: string[];
}

export interface Mcp extends McpScope, McpRules {
  id: string;
  userId: string;
  userLabel: string;
  userEmail: string;
  name: string;
  status: McpStatus;
  createdAt: string;
  createdBy: string | null;
  /** Wer das Wiedereinschalten angefragt hat, solange es wartet. Beim neuen MCP null, dann zählt createdBy. */
  requestedBy: string | null;
  /** Erweiterung, die auf eine zweite Person wartet. Bis dahin gilt die bisherige Einstellung. */
  pendingChange: McpScope | null;
  pendingChangeBy: string | null;
  pendingChangeByLabel: string | null;
  approvedAt: string | null;
  approvedByLabel: string | null;
  approvedWithoutSecondPerson: boolean;
  connections: number;
  lastUsedAt: string | null;
  /** Abweichungen von den Alarmregeln (KONZEPT.md, Abschnitt 9), dürfen auch lockerer sein. */
  alarmOverrides: AlarmOverrides;
  /** Automatisch durch eine Regel gesperrt: nur ein Admin schaltet mit Begründung wieder ein. */
  autoDisabled: { rule: AlarmRuleId; ruleLabel: string; at: string } | null;
}

interface McpRow {
  id: string;
  user_id: string;
  user_label: string;
  user_email: string;
  name: string;
  template: McpTemplate;
  custom_actions: string[];
  source_ids: string[] | null;
  object_levels: Record<string, AreaLevel> | null;
  status: McpStatus;
  created_at: Date;
  created_by: string | null;
  requested_by: string | null;
  pending_change: McpScope | null;
  pending_change_by: string | null;
  pending_change_by_label: string | null;
  max_records: number | null;
  max_writes_per_hour: number | null;
  working_hours: WorkingHours | null;
  allowed_networks: string[];
  approved_at: Date | null;
  approved_by_label: string | null;
  approved_without_second_person: boolean;
  connections: number;
  last_used_at: Date | null;
  alarm_overrides: AlarmOverrides;
  auto_disabled_rule: AlarmRuleId | null;
  auto_disabled_at: Date | null;
}

function toMcp(row: McpRow): Mcp {
  return {
    id: row.id,
    userId: row.user_id,
    userLabel: row.user_label,
    userEmail: row.user_email,
    name: row.name,
    template: row.template,
    customActions: row.custom_actions,
    sourceIds: row.source_ids,
    objectLevels: row.object_levels ?? {},
    status: row.status,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    requestedBy: row.requested_by,
    pendingChange: row.pending_change ? normalizeScope(row.pending_change) : null,
    pendingChangeBy: row.pending_change_by,
    pendingChangeByLabel: row.pending_change_by_label,
    maxRecords: row.max_records,
    maxWritesPerHour: row.max_writes_per_hour,
    workingHours: row.working_hours,
    allowedNetworks: row.allowed_networks,
    approvedAt: row.approved_at?.toISOString() ?? null,
    approvedByLabel: row.approved_by_label,
    approvedWithoutSecondPerson: row.approved_without_second_person,
    connections: row.connections,
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    alarmOverrides: row.alarm_overrides ?? {},
    autoDisabled:
      row.status === "disabled" && row.auto_disabled_rule
        ? { rule: row.auto_disabled_rule, ruleLabel: ALARM_RULE_LABELS[row.auto_disabled_rule], at: row.auto_disabled_at!.toISOString() }
        : null,
  };
}

const MCP_SELECT = (sql: AnySql) => sql`
  select m.id, m.user_id, coalesce(u.display_name, u.email) as user_label, u.email as user_email, m.name, m.template,
    m.custom_actions, m.source_ids::text[] as source_ids, m.object_levels, m.status, m.created_at, m.created_by, m.requested_by, m.pending_change,
    m.pending_change_by, (select coalesce(p.display_name, p.email) from users p where p.id = m.pending_change_by)
      as pending_change_by_label,
    m.max_records, m.max_writes_per_hour, m.working_hours, m.allowed_networks, m.approved_at, coalesce(a.display_name, a.email) as approved_by_label,
    m.approved_without_second_person, m.alarm_overrides, m.auto_disabled_rule, m.auto_disabled_at,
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

/** Wer außer den genannten Personen könnte freigeben? */
export async function secondPersons(sql: AnySql, exclude: string[]): Promise<{ admins: number; pruefer: number }> {
  const [row] = await sql<{ admins: number; pruefer: number }[]>`
    select count(*) filter (where role = 'admin')::int as admins, count(*) filter (where role = 'pruefer')::int as pruefer
    from users where active and password_hash is not null and not (id = any(${exclude}::uuid[]))`;
  return row ?? { admins: 0, pruefer: 0 };
}

export type ActivationOutcome =
  | { status: "active"; approvedBy: string; withoutSecondPerson: boolean }
  | { status: "pending" };

/**
 * Braucht ein Schritt von `actor` für den MCP von `ownerId` eine zweite Person, und gibt es eine?
 * - Für jemand anderen ohne ⚡: nein, actor ist selbst die zweite Person.
 * - Für sich selbst oder mit ⚡: ja, eine Person, die weder Inhaber noch actor ist. Gibt es keine: markiert.
 */
export async function activationFor(
  sql: AnySql,
  actor: User,
  ownerId: string,
  options: { execute?: boolean } = {},
): Promise<ActivationOutcome> {
  if (actor.id !== ownerId && !options.execute) return { status: "active", approvedBy: actor.id, withoutSecondPerson: false };
  const others = await secondPersons(sql, [ownerId, actor.id]);
  if (others.admins > 0 || others.pruefer > 0) return { status: "pending" };
  return { status: "active", approvedBy: actor.id, withoutSecondPerson: true };
}

/** Darf `actor` den wartenden MCP oder die wartende Änderung freigeben? Liefert sonst den Grund. */
export async function approvalDenied(sql: AnySql, actor: User, mcp: Mcp): Promise<string | null> {
  if (mcp.status !== "pending" && !mcp.pendingChange) return "Dieser MCP wartet nicht auf eine Freigabe.";
  // Freigegeben wird alles, was wartet. Deshalb zählt jede Person, die davon etwas angefragt hat.
  const requesters = [
    ...(mcp.status === "pending" ? [mcp.requestedBy ?? mcp.createdBy] : []),
    ...(mcp.pendingChange ? [mcp.pendingChangeBy] : []),
  ].filter((id): id is string => id !== null);
  if (actor.id === mcp.userId) return "Den eigenen MCP gibt eine zweite Person frei.";
  if (requesters.includes(actor.id)) return "Die Freigabe gibt eine andere Person als die, die sie angefragt hat.";
  if (actor.role === "admin") return null;
  if (actor.role === "pruefer") {
    const others = await secondPersons(sql, [mcp.userId, ...requesters]);
    if (others.admins > 0) return "Solange es einen weiteren Admin gibt, gibt dieser den MCP frei.";
    return null;
  }
  return "Dafür fehlt die Berechtigung.";
}

export async function createMcp(
  tx: AnySql,
  input: McpScope & { userId: string; name: string; createdBy: string; activation: ActivationOutcome },
): Promise<string> {
  const active = input.activation.status === "active" ? input.activation : null;
  const [row] = await tx<{ id: string }[]>`
    insert into mcps (user_id, name, template, custom_actions, source_ids, object_levels, status, created_by, approved_by,
      approved_at, approved_without_second_person)
    values (${input.userId}, ${input.name}, ${input.template}, ${input.customActions}::text[], ${input.sourceIds}::uuid[],
      ${tx.json(input.objectLevels as unknown as import("postgres").JSONValue)},
      ${input.activation.status}, ${input.createdBy},
      ${active?.approvedBy ?? null}, ${active ? new Date() : null}, ${active?.withoutSecondPerson ?? false})
    returning id`;
  return row!.id;
}

export async function setMcpStatus(
  tx: AnySql,
  id: string,
  activation: Extract<ActivationOutcome, { status: "active" }> | { status: "disabled" } | { status: "pending"; requestedBy: string },
): Promise<void> {
  // Jede Änderung von Hand beendet eine automatische Sperre durch eine Regel.
  if (activation.status === "active") {
    await tx`
      update mcps set status = 'active', approved_by = ${activation.approvedBy}, approved_at = now(),
        approved_without_second_person = ${activation.withoutSecondPerson}, requested_by = null,
        auto_disabled_rule = null, auto_disabled_at = null, auto_disabled_alarm_id = null
      where id = ${id}`;
  } else {
    await tx`
      update mcps set status = ${activation.status}, requested_by = ${activation.status === "pending" ? activation.requestedBy : null},
        auto_disabled_rule = null, auto_disabled_at = null, auto_disabled_alarm_id = null
      where id = ${id}`;
  }
}

/** Rollen, die MCPs verwalten bzw. einsehen. */
export const MCP_ADMIN_ROLES: readonly Role[] = ["admin"];
export const MCP_READ_ROLES: readonly Role[] = ["admin", "pruefer"];

/** Setzt Vorlage, Quellen und Bereiche sofort und verwirft eine wartende Änderung. */
export async function applyScope(tx: AnySql, id: string, scope: McpScope): Promise<void> {
  await tx`
    update mcps set template = ${scope.template}, custom_actions = ${scope.customActions}::text[],
      source_ids = ${scope.sourceIds}::uuid[], object_levels = ${tx.json(scope.objectLevels as unknown as import("postgres").JSONValue)},
      pending_change = null, pending_change_by = null, pending_change_at = null
    where id = ${id}`;
}

/** Merkt eine Erweiterung vor, die eine zweite Person freigeben muss. */
export async function requestScope(tx: AnySql, id: string, scope: McpScope, requestedBy: string): Promise<void> {
  await tx`
    update mcps set pending_change = ${tx.json(scope as unknown as import("postgres").JSONValue)},
      pending_change_by = ${requestedBy}, pending_change_at = now()
    where id = ${id}`;
}

export async function setAlarmOverrides(tx: AnySql, id: string, overrides: AlarmOverrides): Promise<void> {
  await tx`update mcps set alarm_overrides = ${tx.json(overrides as unknown as import("postgres").JSONValue)} where id = ${id}`;
}

export async function setMcpRules(tx: AnySql, id: string, rules: McpRules): Promise<void> {
  await tx`
    update mcps set max_records = ${rules.maxRecords}, max_writes_per_hour = ${rules.maxWritesPerHour},
      working_hours = ${rules.workingHours ? tx.json(rules.workingHours as unknown as import("postgres").JSONValue) : null},
      allowed_networks = ${rules.allowedNetworks}::text[]
    where id = ${id}`;
}
