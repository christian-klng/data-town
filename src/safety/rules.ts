import type { AnySql } from "../auth/users.js";
import type { McpRules, WorkingHours } from "../mcp/mcps.js";

/**
 * Sperrregeln (KONZEPT.md, Abschnitt 9): höchstens X Datensätze pro Abfrage (kürzen), höchstens X Schreibvorgänge
 * pro Stunde und MCP, Zugriff nur zu Arbeitszeiten. Global für alle, pro MCP nur strenger: Es gilt der strengste Wert,
 * bei der Arbeitszeit müssen beide passen.
 */

export interface RuleSettings {
  maxRecords: number;
  maxWritesPerHour: number;
  workingHoursEnabled: boolean;
  workingDays: number[];
  workingStart: string;
  workingEnd: string;
  timezone: string;
  updatedAt: string;
  updatedByLabel: string | null;
}

export const WEEKDAY_LABELS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"] as const;

export async function getRuleSettings(sql: AnySql): Promise<RuleSettings> {
  const [row] = await sql<
    {
      max_records: number;
      max_writes_per_hour: number;
      working_hours_enabled: boolean;
      working_days: number[];
      working_start: string;
      working_end: string;
      timezone: string;
      updated_at: Date;
      updated_by_label: string | null;
    }[]
  >`
    select r.*, coalesce(u.display_name, u.email) as updated_by_label
    from rule_settings r left join users u on u.id = r.updated_by`;
  if (!row) throw new Error("Die Sperrregeln fehlen in der Datenbank.");
  return {
    maxRecords: row.max_records,
    maxWritesPerHour: row.max_writes_per_hour,
    workingHoursEnabled: row.working_hours_enabled,
    workingDays: row.working_days,
    workingStart: row.working_start,
    workingEnd: row.working_end,
    timezone: row.timezone,
    updatedAt: row.updated_at.toISOString(),
    updatedByLabel: row.updated_by_label,
  };
}

export type RuleInput = Omit<RuleSettings, "updatedAt" | "updatedByLabel">;

export async function saveRuleSettings(tx: AnySql, input: RuleInput, userId: string): Promise<void> {
  await tx`
    update rule_settings set max_records = ${input.maxRecords}, max_writes_per_hour = ${input.maxWritesPerHour},
      working_hours_enabled = ${input.workingHoursEnabled}, working_days = ${input.workingDays}::int[],
      working_start = ${input.workingStart}, working_end = ${input.workingEnd}, timezone = ${input.timezone},
      updated_at = now(), updated_by = ${userId}`;
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("de-DE", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Was für einen MCP gilt: der strengste Wert aus global und MCP. */
export interface EffectiveRules {
  maxRecords: number;
  maxWritesPerHour: number;
  /** Alle Zeitfenster, die gleichzeitig passen müssen. */
  windows: { label: string; hours: WorkingHours }[];
  timezone: string;
}

export function effectiveRules(settings: RuleSettings, mcp: McpRules): EffectiveRules {
  const windows: EffectiveRules["windows"] = [];
  if (settings.workingHoursEnabled) {
    windows.push({ label: "global", hours: { days: settings.workingDays, start: settings.workingStart, end: settings.workingEnd } });
  }
  if (mcp.workingHours) windows.push({ label: "MCP", hours: mcp.workingHours });
  return {
    maxRecords: Math.min(settings.maxRecords, mcp.maxRecords ?? Infinity),
    maxWritesPerHour: Math.min(settings.maxWritesPerHour, mcp.maxWritesPerHour ?? Infinity),
    windows,
    timezone: settings.timezone,
  };
}

/** Wochentag (1 = Montag) und Minute des Tages in einer Zeitzone. */
export function localTime(now: Date, timezone: string): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(get("weekday")) + 1;
  return { day, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

function toMinutes(value: string): number {
  const [hours, minutes] = value.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

export function describeHours(hours: WorkingHours): string {
  const days = [...hours.days].sort((a, b) => a - b);
  const contiguous = days.length > 1 && days.every((day, i) => i === 0 || day === days[i - 1]! + 1);
  const dayText = contiguous
    ? `${WEEKDAY_LABELS[days[0]! - 1]}–${WEEKDAY_LABELS[days[days.length - 1]! - 1]}`
    : days.map((day) => WEEKDAY_LABELS[day - 1]).join(", ");
  return `${dayText || "keine Tage"} ${hours.start}–${hours.end} Uhr`;
}

/** Liegt der Zeitpunkt in allen Zeitfenstern? Sonst die Meldung für die KI. */
export function checkWorkingHours(rules: EffectiveRules, now = new Date()): { allowed: true } | { allowed: false; message: string } {
  const { day, minutes } = localTime(now, rules.timezone);
  for (const window of rules.windows) {
    const inside =
      window.hours.days.includes(day) && minutes >= toMinutes(window.hours.start) && minutes < toMinutes(window.hours.end);
    if (!inside) {
      return {
        allowed: false,
        message: `Gesperrt durch Regel: Zugriff nur zu Arbeitszeiten (${describeHours(window.hours)}, ${rules.timezone}).`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Schreibvorgänge (✏️ und ⚡) eines MCP in den letzten 60 Minuten, gezählt aus dem Log.
 * Ist die Grenze erreicht: ab wann es wieder geht.
 */
export async function checkWriteLimit(
  sql: AnySql,
  mcpId: string,
  limit: number,
): Promise<{ allowed: true; used: number } | { allowed: false; used: number; retryAt: Date }> {
  const rows = await sql<{ at: Date }[]>`
    select at from audit_log
    where category = 'mcp' and target_id = ${mcpId} and at > now() - interval '60 minutes'
      and action = 'mcp.tool_call' and details->>'outcome' = 'allowed' and details->>'level' in ('draft', 'execute')
    order by at desc`;
  if (rows.length < limit) return { allowed: true, used: rows.length };
  // Wieder möglich, sobald der älteste der letzten `limit` Vorgänge eine Stunde alt ist.
  const oldestCounted = rows[Math.max(0, limit - 1)]?.at ?? new Date();
  return { allowed: false, used: rows.length, retryAt: new Date(oldestCounted.getTime() + 60 * 60 * 1000) };
}

export function formatClock(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone: timezone, hour: "2-digit", minute: "2-digit" }).format(date);
}
