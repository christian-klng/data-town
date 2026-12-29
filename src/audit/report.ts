import { getAlarmRules, describeCondition, describeOverride, ALARM_ACTION_LABELS, ALARM_RULE_LABELS, type AlarmRuleId } from "../alarms/rules.js";
import { userLabel, type AnySql } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { levelAllows, RELEASABLE, type ActionLevel, type Classification } from "../connectors/types.js";
import { accessLookup, expandGrants, grantLevelOf, listGrants, listSourceAccess } from "../mcp/grants.js";
import { loadAreaLimits } from "../mcp/limits.js";
import { globalLevelFor, type AccessMode } from "../shared/access.js";
import { listMcps, TEMPLATE_LABELS } from "../mcp/mcps.js";
import { describeHours, getRuleSettings, WEEKDAY_LABELS } from "../safety/rules.js";
import { listObjects, listSources } from "../sources/sources.js";
import { toEntry, verifyAuditChain, type AuditEntry, type AuditRow, type ChainCheck } from "./audit.js";
import { getRetention, type RetentionView } from "./retention.js";

/**
 * Prüfbericht (KONZEPT.md, Abschnitt 10, „Prüfer-Ansicht“): eine Gesamtsicht zum Prüfen am Stück, nur lesend und
 * druckbar. Für Prüfer und Admins.
 */

const ACCESS_LABELS: Record<ActionLevel, string> = {
  read: "Nur lesen",
  draft: "Lesen + Entwürfe",
  execute: "Lesen + Entwürfe + Ausführen",
};

const STATUS_LABELS: Record<string, string> = { active: "aktiv", pending: "wartet auf Freigabe", disabled: "gesperrt" };

export interface Report {
  generatedAt: string;
  version: string;
  chain: ChainCheck;
  retention: RetentionView;
  sources: {
    id: string;
    name: string;
    kind: string;
    access: string;
    accessWithoutSecondPerson: boolean;
    pendingAccess: string | null;
    health: string | null;
    stopped: boolean;
    counts: Record<Classification, number>;
    missing: number;
    personalMailboxes: number;
  }[];
  rights: {
    userId: string;
    name: string;
    role: string;
    active: boolean;
    sources: { sourceId: string; mode: AccessMode; total: number; read: number; write: number; execute: number }[];
  }[];
  mcps: {
    id: string;
    person: string;
    name: string;
    template: string;
    status: string;
    approvedBy: string | null;
    withoutSecondPerson: boolean;
    autoDisabledRule: string | null;
  }[];
  rules: {
    blocking: { label: string; value: string }[];
    alarms: { label: string; enabled: boolean; condition: string; actions: string }[];
    overrides: { person: string; mcp: string; text: string }[];
  };
  events: AuditEntry[];
}

/** Aktionen, die im Block „Besondere Vorgänge“ stehen. */
const EVENT_ACTIONS = ["emergency.started", "emergency.ended", "source.access_approved", "retention.changed", "retention.approved"];

export async function buildReport(sql: AnySql, version: string): Promise<Report> {
  const [chain, retention, sources, grants, mcps, settings, alarmRules, sourceAccess, limits] = await Promise.all([
    verifyAuditChain(sql),
    getRetention(sql),
    listSources(sql),
    listGrants(sql),
    listMcps(sql),
    getRuleSettings(sql),
    getAlarmRules(sql),
    listSourceAccess(sql),
    loadAreaLimits(sql),
  ]);
  const accessOf = accessLookup(sourceAccess);
  const stops = await sql<{ source_id: string | null }[]>`select source_id from emergency_stops where ended_at is null and scope = 'source'`;
  const stopped = new Set(stops.map((stop) => stop.source_id));
  const objectsBySource = new Map(await Promise.all(sources.map(async (source) => [source.id, await listObjects(sql, source.id)] as const)));
  const allObjects = [...objectsBySource.values()].flat();
  const expanded = expandGrants(grants, allObjects);
  const users = await sql<{ id: string; email: string; display_name: string | null; role: string; active: boolean }[]>`
    select id, email, display_name, role, active from users where password_hash is not null or active
    order by lower(coalesce(display_name, email))`;

  const rights = users.map((user) => {
    const own = new Map(expanded.filter((grant) => grant.userId === user.id).map((grant) => [grant.objectId, grant]));
    return {
      userId: user.id,
      name: userLabel({ displayName: user.display_name, email: user.email }),
      role: user.role,
      active: user.active,
      sources: sources.map((source) => {
        // Vergebbar: freigegeben und nicht verschwunden.
        const objects = (objectsBySource.get(source.id) ?? []).filter((object) => RELEASABLE.includes(object.classification) && !object.missingSince);
        const mode = accessOf(user.id, source.id);
        let read = 0;
        let write = 0;
        let execute = 0;
        for (const object of objects) {
          const level = mode === "global" ? globalLevelFor(object, limits.get(object.id)?.level ?? null, user.id) : grantLevelOf(own.get(object.id));
          if (!level) continue;
          read++;
          if (levelAllows(level, "draft")) write++;
          if (levelAllows(level, "execute")) execute++;
        }
        return { sourceId: source.id, mode, total: objects.length, read, write, execute };
      }),
    };
  });

  const overrides: Report["rules"]["overrides"] = [];
  for (const mcp of mcps) {
    const parts: string[] = [];
    if (mcp.maxRecords !== null) parts.push(`höchstens ${mcp.maxRecords} Datensätze pro Abfrage`);
    if (mcp.maxWritesPerHour !== null) parts.push(`höchstens ${mcp.maxWritesPerHour} Schreibvorgänge pro Stunde`);
    if (mcp.workingHours) parts.push(`Arbeitszeit ${describeHours(mcp.workingHours)}`);
    if (mcp.allowedNetworks.length) parts.push(`nur aus ${mcp.allowedNetworks.join(", ")}`);
    for (const [rule, override] of Object.entries(mcp.alarmOverrides)) {
      if (override) parts.push(`${ALARM_RULE_LABELS[rule as AlarmRuleId]}: ${describeOverride(rule as AlarmRuleId, override)}`);
    }
    if (parts.length) overrides.push({ person: mcp.userLabel, mcp: mcp.name, text: parts.join(" · ") });
  }

  const eventRows = await sql<AuditRow[]>`
    select * from audit_log
    where action = any(${EVENT_ACTIONS}::text[])
      or details ->> 'withoutSecondPerson' = 'true'
      or details ->> 'selfGranted' = 'true'
      or details ->> 'withoutReviewer' = 'true'
      or (action = 'mcp.disabled' and details ->> 'automatic' = 'true')
      or (action = 'source.access_changed' and details ->> 'to' = 'execute')
    order by id desc limit 500`;
  const eventEntries = eventRows.map(toEntry);

  return {
    generatedAt: new Date().toISOString(),
    version,
    chain,
    retention,
    sources: sources.map((source) => ({
      id: source.id,
      name: source.name,
      kind: connectorFor(source.kind).label,
      access: ACCESS_LABELS[source.accessLevel],
      accessWithoutSecondPerson: source.accessWithoutSecondPerson,
      pendingAccess: source.pendingAccessLevel ? ACCESS_LABELS[source.pendingAccessLevel] : null,
      health: source.healthStatus,
      stopped: stopped.has(source.id),
      counts: source.counts,
      missing: source.missingCount,
      personalMailboxes: (objectsBySource.get(source.id) ?? []).filter((object) => object.ownerUserId !== null && object.parentId === null).length,
    })),
    rights,
    mcps: mcps.map((mcp) => ({
      id: mcp.id,
      person: mcp.userLabel,
      name: mcp.name,
      template: TEMPLATE_LABELS[mcp.template],
      status: STATUS_LABELS[mcp.status] ?? mcp.status,
      approvedBy: mcp.approvedByLabel,
      withoutSecondPerson: mcp.approvedWithoutSecondPerson,
      autoDisabledRule: mcp.autoDisabled?.ruleLabel ?? null,
    })),
    rules: {
      blocking: [
        { label: "Höchstens Datensätze pro Abfrage", value: String(settings.maxRecords) },
        { label: "Höchstens Schreibvorgänge pro Stunde und MCP", value: String(settings.maxWritesPerHour) },
        {
          label: "Zugriff nur zu Arbeitszeiten",
          value: settings.workingHoursEnabled
            ? `${settings.workingDays.map((day) => WEEKDAY_LABELS[day - 1]).join(", ")} ${settings.workingStart}–${settings.workingEnd} (${settings.timezone})`
            : "aus",
        },
        { label: "Löschfrist des Protokolls", value: `${retention.days} Tage (gelöscht wird monatsweise, höchstens etwa ein Monat länger)` },
      ],
      alarms: alarmRules.map((rule) => ({
        label: rule.label,
        enabled: rule.enabled,
        condition: describeCondition(rule),
        actions: rule.actions.map((action) => ALARM_ACTION_LABELS[action]).join(", "),
      })),
      overrides,
    },
    events: eventEntries,
  };
}
