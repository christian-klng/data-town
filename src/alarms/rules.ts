import type { AnySql } from "../auth/users.js";

/**
 * Alarmregeln (KONZEPT.md, Abschnitt 9): fester Katalog mit vier Regeln, global ein- und ausschaltbar, mit anpassbaren
 * Werten und Aktionen. Bei den beiden MCP-Regeln gibt es pro MCP eine Abweichung, die auch lockerer sein darf.
 */

export type AlarmRuleId = "unusual_queries" | "personal_queries" | "failed_logins" | "source_red";
export type AlarmAction = "email" | "sms" | "task" | "lock";

export const ALARM_RULE_IDS: readonly AlarmRuleId[] = ["unusual_queries", "personal_queries", "failed_logins", "source_red"];
export const ALARM_ACTIONS: readonly AlarmAction[] = ["email", "sms", "task", "lock"];
/** Regeln mit Abweichung pro MCP. */
export const MCP_RULES: readonly AlarmRuleId[] = ["unusual_queries", "personal_queries"];

export const ALARM_RULE_LABELS: Record<AlarmRuleId, string> = {
  unusual_queries: "Ungewöhnlich viele Abfragen",
  personal_queries: "Viele Abfragen auf 🟡 Daten",
  failed_logins: "Mehrere fehlgeschlagene Logins",
  source_red: "Quelle steht auf 🔴",
};

export const ALARM_ACTION_LABELS: Record<AlarmAction, string> = {
  email: "E-Mail",
  sms: "SMS",
  task: "Aufgabe",
  lock: "MCPs sperren",
};

export interface AlarmRule {
  rule: AlarmRuleId;
  label: string;
  /** Worauf sich die Regel bezieht. */
  subject: "mcp" | "user" | "source";
  enabled: boolean;
  /** unusual_queries: Faktor zum Durchschnitt; personal_queries und failed_logins: Anzahl im Zeitfenster. */
  threshold: number | null;
  /** Nur unusual_queries: Untergrenze an Abfragen pro Stunde. */
  minimum: number | null;
  windowMinutes: number;
  actions: AlarmAction[];
  /** Aktionen, die diese Regel überhaupt kennt („MCPs sperren“ nicht bei Quellen). */
  allowedActions: AlarmAction[];
  updatedAt: string;
  updatedByLabel: string | null;
}

export const RULE_SUBJECTS: Record<AlarmRuleId, AlarmRule["subject"]> = {
  unusual_queries: "mcp",
  personal_queries: "mcp",
  failed_logins: "user",
  source_red: "source",
};

export function allowedActions(rule: AlarmRuleId): AlarmAction[] {
  return rule === "source_red" ? ["email", "sms", "task"] : [...ALARM_ACTIONS];
}

/** Kurze Beschreibung der Bedingung, für Oberfläche, Mails und Aufgaben. */
export function describeCondition(rule: Pick<AlarmRule, "rule" | "threshold" | "minimum" | "windowMinutes">): string {
  switch (rule.rule) {
    case "unusual_queries":
      return `mehr als ${rule.threshold}× der Durchschnitt der letzten 14 Tage und mindestens ${rule.minimum} Abfragen pro Stunde`;
    case "personal_queries":
      return `mehr als ${rule.threshold} Abfragen auf 🟡-Objekte pro Stunde (ohne das eigene Postfach)`;
    case "failed_logins":
      return `ab ${rule.threshold} fehlgeschlagenen Logins in ${rule.windowMinutes} Minuten`;
    case "source_red":
      return "die Ampel einer Quelle wechselt auf 🔴";
  }
}

interface RuleRow {
  rule: AlarmRuleId;
  enabled: boolean;
  threshold: number | null;
  minimum: number | null;
  window_minutes: number;
  actions: AlarmAction[];
  updated_at: Date;
  updated_by_label: string | null;
}

export async function getAlarmRules(sql: AnySql): Promise<AlarmRule[]> {
  const rows = await sql<RuleRow[]>`
    select r.*, coalesce(u.display_name, u.email) as updated_by_label
    from alarm_rules r left join users u on u.id = r.updated_by`;
  return ALARM_RULE_IDS.map((id) => rows.find((row) => row.rule === id))
    .filter((row): row is RuleRow => Boolean(row))
    .map((row) => ({
      rule: row.rule,
      label: ALARM_RULE_LABELS[row.rule],
      subject: RULE_SUBJECTS[row.rule],
      enabled: row.enabled,
      threshold: row.threshold,
      minimum: row.minimum,
      windowMinutes: row.window_minutes,
      actions: ALARM_ACTIONS.filter((action) => row.actions.includes(action)),
      allowedActions: allowedActions(row.rule),
      updatedAt: row.updated_at.toISOString(),
      updatedByLabel: row.updated_by_label,
    }));
}

export type AlarmRuleInput = Pick<AlarmRule, "enabled" | "threshold" | "minimum" | "windowMinutes" | "actions">;

export async function saveAlarmRule(tx: AnySql, rule: AlarmRuleId, input: AlarmRuleInput, userId: string): Promise<void> {
  await tx`
    update alarm_rules set enabled = ${input.enabled}, threshold = ${input.threshold}, minimum = ${input.minimum},
      window_minutes = ${input.windowMinutes}, actions = ${input.actions}::text[], updated_at = now(), updated_by = ${userId}
    where rule = ${rule}`;
}

/** Abweichung eines MCP: aus oder eigene Werte. */
export type AlarmOverride = { enabled: false } | { enabled: true; threshold: number; minimum?: number | null };
export type AlarmOverrides = Partial<Record<"unusual_queries" | "personal_queries", AlarmOverride>>;

/** Was für einen MCP gilt: global, außer er hat eine Abweichung. */
export function ruleForMcp(rule: AlarmRule, overrides: AlarmOverrides): { enabled: boolean; threshold: number; minimum: number } {
  const override = overrides[rule.rule as keyof AlarmOverrides];
  const base = { enabled: rule.enabled, threshold: rule.threshold ?? 0, minimum: rule.minimum ?? 0 };
  if (!rule.enabled || !override) return base;
  if (!override.enabled) return { ...base, enabled: false };
  return { enabled: true, threshold: override.threshold, minimum: override.minimum ?? base.minimum };
}

export function describeOverride(rule: AlarmRuleId, override: AlarmOverride): string {
  if (!override.enabled) return "für diesen MCP aus";
  if (rule === "unusual_queries") return `ab ${override.threshold}× Durchschnitt${override.minimum ? `, mindestens ${override.minimum}` : ""}`;
  return `ab mehr als ${override.threshold} pro Stunde`;
}
