import type postgres from "postgres";
import type { AnySql } from "../auth/users.js";
import { ALARM_RULE_LABELS, type AlarmRuleId } from "./rules.js";

/**
 * Aufgabenliste (KONZEPT.md, Abschnitt 9): entsteht durch Alarmregeln und durch die Sicherheits-Übersicht. Pro Regel und Betroffenem höchstens eine offene
 * Aufgabe; ein erneuter Alarm vermerkt „erneut ausgelöst am …“. Erledigen braucht eine Notiz.
 */

export type SubjectType = "mcp" | "user" | "source" | "security";

/** Erinnerung der Sicherheits-Übersicht (security/reminder.ts), keine Alarmregel. Schließt sich selbst. */
export const SECURITY_TASK_RULE = "security_expired";
/** Die Übersicht gibt es einmal pro Instanz, deshalb eine feste Kennung. */
export const SECURITY_TASK_SUBJECT = "00000000-0000-0000-0000-000000000000";
export type TaskRule = AlarmRuleId | typeof SECURITY_TASK_RULE;

export interface TaskDetails {
  value?: number | null;
  threshold?: number | null;
  condition?: string;
  measured?: string;
  windowFrom?: string;
  windowTo?: string;
  userId?: string | null;
  userLabel?: string | null;
  mcpId?: string | null;
  mcpName?: string | null;
  sourceId?: string | null;
  sourceName?: string | null;
  /** MCPs, die mit dieser Aufgabe automatisch gesperrt wurden. */
  lockedMcpIds?: string[];
}

export interface TaskMcp {
  id: string;
  name: string;
  userLabel: string;
  status: "pending" | "active" | "disabled";
  /** Noch durch diese Regel gesperrt. */
  stillLocked: boolean;
}

export interface Task {
  id: string;
  alarmId: string | null;
  rule: TaskRule;
  ruleLabel: string;
  subjectType: SubjectType;
  subjectId: string;
  title: string;
  details: TaskDetails;
  status: "open" | "done";
  createdAt: string;
  retriggeredAt: string[];
  doneAt: string | null;
  doneByLabel: string | null;
  doneNote: string | null;
  lockedMcps: TaskMcp[];
}

interface TaskRow {
  id: string;
  alarm_id: string | null;
  rule: TaskRule;
  subject_type: SubjectType;
  subject_id: string;
  title: string;
  details: TaskDetails;
  status: "open" | "done";
  created_at: Date;
  retriggered_at: Date[];
  done_at: Date | null;
  done_by_label: string | null;
  done_note: string | null;
}

/** Legt eine Aufgabe an oder vermerkt bei einer offenen Aufgabe, dass die Regel erneut ausgelöst hat. */
export async function openOrRetrigger(
  tx: AnySql,
  input: { alarmId: string; rule: AlarmRuleId; subjectType: SubjectType; subjectId: string; title: string; details: TaskDetails },
): Promise<{ id: string; created: boolean }> {
  const [open] = await tx<{ id: string; details: TaskDetails }[]>`
    select id, details from tasks where rule = ${input.rule} and subject_id = ${input.subjectId} and status = 'open' for update`;
  if (open) {
    const locked = [...new Set([...(open.details.lockedMcpIds ?? []), ...(input.details.lockedMcpIds ?? [])])];
    await tx`
      update tasks set retriggered_at = retriggered_at || now(),
        details = details || ${tx.json({ lockedMcpIds: locked })}
      where id = ${open.id}`;
    return { id: open.id, created: false };
  }
  const [row] = await tx<{ id: string }[]>`
    insert into tasks (alarm_id, rule, subject_type, subject_id, title, details)
    values (${input.alarmId}, ${input.rule}, ${input.subjectType}, ${input.subjectId}, ${input.title},
      ${tx.json(input.details as unknown as postgres.JSONValue)})
    returning id`;
  return { id: row!.id, created: true };
}

export async function listTasks(sql: AnySql, filter: { status?: "open" | "all"; id?: string } = {}): Promise<Task[]> {
  const rows = await sql<TaskRow[]>`
    select * from tasks
    where (${filter.status ?? "all"} = 'all' or status = 'open')
      and (${filter.id ?? null}::uuid is null or id = ${filter.id ?? null}::uuid)
    order by (status = 'open') desc, coalesce(done_at, created_at) desc
    limit 500`;
  const mcpIds = [...new Set(rows.flatMap((row) => row.details.lockedMcpIds ?? []))];
  const mcps = mcpIds.length
    ? await sql<{ id: string; name: string; user_label: string; status: TaskMcp["status"]; auto_disabled_rule: string | null }[]>`
        select m.id, m.name, coalesce(u.display_name, u.email) as user_label, m.status, m.auto_disabled_rule
        from mcps m join users u on u.id = m.user_id where m.id = any(${mcpIds}::uuid[])`
    : [];
  return rows.map((row) => ({
    id: row.id,
    alarmId: row.alarm_id,
    rule: row.rule,
    ruleLabel: row.rule === SECURITY_TASK_RULE ? "Sicherheits-Übersicht" : ALARM_RULE_LABELS[row.rule],
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    title: row.title,
    details: row.details,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    retriggeredAt: row.retriggered_at.map((date) => date.toISOString()),
    doneAt: row.done_at?.toISOString() ?? null,
    doneByLabel: row.done_by_label,
    doneNote: row.done_note,
    lockedMcps: (row.details.lockedMcpIds ?? []).flatMap((id) => {
      const mcp = mcps.find((entry) => entry.id === id);
      return mcp
        ? [{ id: mcp.id, name: mcp.name, userLabel: mcp.user_label, status: mcp.status, stillLocked: mcp.status === "disabled" && mcp.auto_disabled_rule !== null }]
        : [];
    }),
  }));
}

export async function getTask(sql: AnySql, id: string): Promise<Task | null> {
  return (await listTasks(sql, { id }))[0] ?? null;
}

export async function countOpenTasks(sql: AnySql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`select count(*)::int as count from tasks where status = 'open'`;
  return row?.count ?? 0;
}

export async function completeTask(tx: AnySql, id: string, by: { id: string; label: string }, note: string): Promise<boolean> {
  const result = await tx`
    update tasks set status = 'done', done_at = now(), done_by = ${by.id}, done_by_label = ${by.label}, done_note = ${note}
    where id = ${id} and status = 'open'`;
  return result.count > 0;
}
