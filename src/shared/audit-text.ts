/**
 * Lesbare Texte für das Protokoll. Geteilt von Oberfläche (Protokoll, Mein Protokoll, Prüfbericht) und Server
 * (CSV-Export), damit beide dasselbe zeigen. Ohne fremde Abhängigkeiten.
 */

import { ACCESS_MODE_LABELS, type AccessMode } from "./access.js";

export interface AuditTextEntry {
  category: "login" | "admin" | "mcp" | "system";
  action: string;
  details: Record<string, unknown>;
}

const ROLE_LABELS: Record<string, string> = { admin: "Admin", pruefer: "Prüfer", mitarbeiter: "Mitarbeiter" };

export const ACTION_LABELS: Record<string, string> = {
  "login.success": "Anmeldung",
  "login.failed": "Anmeldung fehlgeschlagen",
  logout: "Abmeldung",
  "setup.code_verified": "Einrichtungscode bestätigt",
  "setup.code_failed": "Falscher Einrichtungscode",
  "setup.admin_created": "Erster Admin angelegt",
  "setup.completed": "Einrichtung abgeschlossen",
  "user.created": "Nutzer angelegt",
  "user.invite_renewed": "Neuer Einladungslink",
  "user.reset": "Konto zurückgesetzt",
  "user.role_changed": "Rolle geändert",
  "user.activated": "Zugang aktiviert",
  "user.deactivated": "Zugang deaktiviert",
  "account.password_set": "Passwort festgelegt",
  "account.password_changed": "Passwort geändert",
  "account.totp_enabled": "Zweiter Faktor eingerichtet",
  "account.totp_disabled": "Zweiter Faktor abgeschaltet",
  "account.recovery_codes_renewed": "Neue Wiederherstellungscodes",
  "source.created": "Quelle angebunden",
  "source.probed": "Anbindung geprüft",
  "source.renamed": "Quelle umbenannt",
  "source.responsible_changed": "Zuständige Person geändert",
  "source.deleted": "Quelle entfernt",
  "source.synced": "Quelle synchronisiert",
  "source.access_changed": "Einstellung der Quelle geändert",
  "source.access_requested": "⚡ für Quelle angefragt",
  "source.access_approved": "⚡ für Quelle freigegeben",
  "source.access_discarded": "Anfrage ⚡ verworfen",
  "object.classified": "Objekt eingestuft",
  "object.renamed": "Bereich umbenannt",
  "grant.changed": "Recht geändert",
  "access.changed": "Zugriff auf Quelle geändert",
  "area.limit_changed": "Grenze des Bereichs geändert",
  "mcp.created": "MCP angelegt",
  "mcp.renamed": "MCP umbenannt",
  "mcp.disabled": "MCP gesperrt",
  "mcp.enabled": "MCP aktiviert",
  "mcp.enable_requested": "MCP wartet auf Freigabe",
  "mcp.approved": "MCP freigegeben",
  "mcp.scope_changed": "Zugriff des MCP geändert",
  "mcp.scope_requested": "Erweiterung des MCP angefragt",
  "mcp.scope_approved": "Erweiterung des MCP freigegeben",
  "mcp.scope_discarded": "Erweiterung des MCP verworfen",
  "mcp.rules_changed": "Regeln des MCP geändert",
  "emergency.started": "Not-Aus ausgelöst",
  "emergency.ended": "Not-Aus aufgehoben",
  "rules.changed": "Sperrregeln geändert",
  "mcp.deleted": "MCP gelöscht",
  "mcp.connected": "KI-Werkzeug verbunden",
  "mcp.disconnected": "Verbindung getrennt",
  "mcp.token_reuse": "Token doppelt benutzt, Verbindung gesperrt",
  "mcp.tool_call": "Werkzeug-Aufruf",
  "mcp.file_transfer": "Datei übertragen",
  "mcp.network_blocked": "Aufruf aus fremdem Netz abgelehnt",
  "account.linked": "Postfach zugeordnet",
  "account.removed": "Zuordnung entfernt",
  "account.shared_added": "Gemeinsames Postfach angelegt",
  "account.shared_removed": "Gemeinsames Postfach entfernt",
  "account.secret_set": "App-Passwort hinterlegt",
  "account.secret_removed": "App-Passwort gelöscht",
  "account.secret_revoked": "App-Passwort widerrufen",
  "alarm.triggered": "Alarm ausgelöst",
  "alarm.all_clear": "Entwarnung",
  "alarm_rule.changed": "Alarmregel geändert",
  "mcp.alarm_overrides_changed": "Alarm-Abweichung des MCP geändert",
  "task.created": "Aufgabe angelegt",
  "task.retriggered": "Aufgabe erneut ausgelöst",
  "task.done": "Aufgabe erledigt",
  "notification.failed": "Benachrichtigung gescheitert",
  "notifications.email_saved": "E-Mail-Versand eingerichtet",
  "notifications.email_removed": "E-Mail-Versand entfernt",
  "notifications.email_test": "Test-Mail",
  "notifications.sms_saved": "SMS eingerichtet",
  "notifications.sms_removed": "SMS entfernt",
  "notifications.sms_test": "Test-SMS",
  "notifications.collect_changed": "Sammeladresse geändert",
  "account.phone_set": "Handynummer hinterlegt",
  "account.phone_removed": "Handynummer entfernt",
  "user.link_emailed": "Link per E-Mail verschickt",
  "audit.month_deleted": "Monat nach Löschfrist gelöscht",
  "audit.exported": "Protokoll exportiert",
  "system.restore": "Backup eingespielt",
  "system.master_key_changed": "Hauptschlüssel gewechselt",
  "retention.requested": "Änderung der Löschfrist vorgeschlagen",
  "retention.changed": "Löschfrist geändert",
  "retention.approved": "Löschfrist-Änderung zugestimmt",
  "retention.discarded": "Löschfrist-Änderung verworfen",
  "reviewers.notified": "Prüfer benachrichtigt",
  "security.answered": "Sicherheitsfrage beantwortet",
  "security.access_reviewed": "Zugriffe geprüft",
};

const ALARM_RULES: Record<string, string> = {
  unusual_queries: "Ungewöhnlich viele Abfragen",
  personal_queries: "Viele Abfragen auf 🟡 Daten",
  failed_logins: "Mehrere fehlgeschlagene Logins",
  source_red: "Quelle steht auf 🔴",
  security_expired: "Sicherheits-Übersicht",
};
const ALARM_FIELDS: Record<string, string> = { enabled: "an", threshold: "Schwelle", minimum: "Untergrenze", windowMinutes: "Minuten", actions: "Aktionen" };
const CHANNELS: Record<string, string> = { email: "E-Mail", sms: "SMS" };

function alarmActions(value: unknown): string {
  const a = (value ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const parts: string[] = [];
  if (a.email) parts.push(a.email.status === "queued" ? `E-Mail an ${String(a.email.recipients)}` : "E-Mail nicht gesendet: kein E-Mail-Versand eingerichtet");
  if (a.sms) parts.push(a.sms.status === "queued" ? `SMS an ${String(a.sms.sent)}${a.sms.fallbackEmail ? `, ${String(a.sms.fallbackEmail)} per E-Mail` : ""}` : "SMS: kein SMS-Konto, per E-Mail");
  if (a.lock) parts.push(`gesperrt: ${((a.lock.mcps as string[] | undefined) ?? []).join(", ") || "keine aktiven MCPs"}`);
  if (a.task) parts.push(a.task.created ? "Aufgabe angelegt" : "Aufgabe vermerkt");
  return parts.join(" · ");
}

const CLASS_LABELS: Record<string, string> = {
  unclassified: "Nicht eingestuft",
  public: "Öffentlich",
  internal: "Intern",
  personal: "Personenbezogen",
  blocked: "Gesperrt",
};

const REASONS_MCP: Record<string, string> = {
  object_unknown: "Objekt unbekannt",
  object_not_released: "Objekt nicht freigegeben",
  not_granted: "kein Recht",
  source_message: "Meldung der Quelle",
  access_error: "Zugang zur Quelle gestört",
  source_error: "Fehler der Quelle",
  source_not_in_mcp: "Quelle nicht für diesen MCP",
  level_not_granted: "Stufe fehlt",
  action_not_allowed: "Aktion nicht freigegeben",
  emergency_stop: "Not-Aus",
  outside_working_hours: "außerhalb der Arbeitszeit",
  write_limit: "Schreiblimit erreicht",
  network_not_allowed: "nicht aus einem freigegebenen Netz",
  connection_inactive: "Verbindung oder MCP nicht mehr aktiv",
  not_allowed: "Recht fehlt inzwischen",
};

const AREA_TEXT: Record<string, string> = { none: "nichts", read: "👁 Lesen", draft: "✏️ Schreiben", execute: "⚡ Ausführen" };
const PROBE_TEXT: Record<string, string> = {
  reachable: "erreichbar",
  unreachable: "nicht erreichbar",
  unresolved: "Name nicht auflösbar",
  blocked: "gesperrte Adresse",
};

const ACCESS_TEXT: Record<string, string> = { read: "Nur lesen", draft: "Lesen + Entwürfe", execute: "Lesen + Entwürfe + Ausführen" };
const RULE_TEXT: Record<string, string> = {
  maxRecords: "Datensätze pro Abfrage",
  maxWritesPerHour: "Schreibvorgänge pro Stunde",
  workingHoursEnabled: "Arbeitszeit",
  workingDays: "Tage",
  workingStart: "Beginn",
  workingEnd: "Ende",
  timezone: "Zeitzone",
};
const SCOPE_TEXT: Record<string, string> = { global: "global", source: "Quelle", user: "Person" };

function rights(value: unknown): string {
  const r = value as { read?: boolean; write?: boolean; execute?: boolean } | null;
  if (!r || (!r.read && !r.write)) return "kein Recht";
  return r.execute ? "Lesen, Schreiben, Ausführen" : r.write ? "Lesen und Schreiben" : "Lesen";
}

export const CATEGORY_LABELS: Record<AuditTextEntry["category"], string> = { login: "Anmeldung", admin: "Admin", mcp: "MCP", system: "System" };

const REASONS: Record<string, string> = {
  invalid: "E-Mail oder Passwort falsch",
  second_factor: "falscher Code (zweiter Faktor)",
  locked: "gesperrt nach Fehlversuchen",
  inactive: "Zugang deaktiviert",
  completed: "Einrichtung schon abgeschlossen",
};

/** Details lesbar machen, Rollen und Gründe übersetzen. */
export function describeAudit(entry: AuditTextEntry): string {
  const d = entry.details;
  const role = (value: unknown) => ROLE_LABELS[String(value)] ?? String(value ?? "");
  switch (entry.action) {
    case "user.role_changed":
      return `${String(d.user ?? "")}: ${role(d.from)} → ${role(d.to)}`;
    case "user.created":
      return `${String(d.user ?? "")} (${String(d.email ?? "")}) als ${role(d.role)}`;
    case "login.success":
      return `${role(d.role)}${d.mfa ? ", mit zweitem Faktor" : ""}${d.recoveryCode ? ", mit Wiederherstellungscode" : ""}`;
    case "login.failed":
    case "setup.code_failed": {
      const reason = typeof d.reason === "string" ? `Grund: ${REASONS[d.reason] ?? d.reason}` : "";
      return typeof d.email === "string" ? `${reason} (${d.email})` : reason;
    }
    case "setup.admin_created":
      return `${String(d.user ?? "")} (${String(d.email ?? "")})`;
    case "setup.completed":
      return "erster Admin mit zweitem Faktor";
    case "system.restore":
      return `${String(d.file ?? "")} mit Version ${String(d.appVersion ?? "")}${typeof d.safetyBackup === "string" ? `, vorheriger Stand in ${d.safetyBackup}` : ""}`;
    case "system.master_key_changed":
      return `${String(d.entries ?? "")} Einträge im Tresor neu verschlüsselt`;
    case "account.password_set":
      return typeof d.via === "string" ? `über ${d.via}` : "";
    case "object.classified":
      return `${String(d.source ?? "")} / ${String(d.object ?? "")}: ${CLASS_LABELS[String(d.from)] ?? ""} → ${d.inherited ? "geerbt " : ""}${CLASS_LABELS[String(d.to)] ?? ""}`;
    case "object.renamed":
      return `${String(d.source ?? "")}: ${String(d.from ?? "")} → ${String(d.to ?? "")}`;
    case "grant.changed":
      return `${String(d.user ?? "")} · ${String(d.source ?? "")} / ${String(d.object ?? "")}: ${rights(d.from)} → ${d.inherit ? "geerbt: " : ""}${rights(d.to)}${d.exception ? " (Ausnahme)" : ""}${d.selfGranted ? " (selbst vergeben)" : ""}`;
    case "access.changed": {
      const mode = (value: unknown) => ACCESS_MODE_LABELS[value as AccessMode] ?? String(value);
      return `${String(d.user ?? "")} · ${String(d.source ?? "")}: ${mode(d.from)} → ${mode(d.to)}${d.selfGranted ? " (selbst vergeben)" : ""}`;
    }
    case "area.limit_changed": {
      const level = (value: unknown) => (value === null || value === undefined ? "wie darüber" : (AREA_TEXT[String(value)] ?? String(value)));
      const off = Array.isArray(d.disabledActions) && d.disabledActions.length ? ` (aus: ${d.disabledActions.join(", ")})` : "";
      return `${String(d.source ?? "")} / ${String(d.object ?? "")}: ${level(d.from)} → ${level(d.to)}${off}`;
    }
    case "account.linked":
    case "account.removed":
    case "account.secret_set":
    case "account.secret_removed":
    case "account.secret_revoked":
    case "account.shared_added":
    case "account.shared_removed": {
      const who = typeof d.user === "string" ? `${d.user} · ` : "";
      const how = d.origin === "auto" ? " (über die E-Mail-Adresse)" : d.origin === "manual" ? " (von Hand)" : "";
      const from = typeof d.from === "string" ? ` statt ${d.from}` : "";
      return `${String(d.source ?? "")}: ${who}${String(d.login ?? "")}${from}${how}`;
    }
    case "mcp.tool_call": {
      const target = `${typeof d.object === "string" ? ` · ${d.object}` : ""}${refsText(d.refs)}${typeof d.destination === "string" ? ` → ${d.destination}` : ""}`;
      const reason = REASONS_MCP[String(d.reason)] ?? String(d.reason ?? "");
      const outcome = d.outcome === "allowed" ? "erlaubt" : d.outcome === "blocked" ? `abgelehnt: ${reason}` : `Fehler: ${reason}`;
      return `${String(d.mcp ?? "")} · ${String(d.client ?? "")}: ${String(d.tool ?? "")}${target} (${outcome})`;
    }
    case "mcp.file_transfer": {
      const reason = REASONS_MCP[String(d.reason)] ?? String(d.reason ?? "");
      const outcome = d.outcome === "allowed" ? "erlaubt" : d.outcome === "blocked" ? `abgelehnt: ${reason}` : `Fehler: ${reason}`;
      const what = d.direction === "upload" ? "hochgeladen" : "heruntergeladen";
      const bytes = typeof d.bytes === "number" ? `, ${Math.ceil(d.bytes / 1024)} KB` : "";
      // Ältere Einträge nennen noch den Pfad, neue nur Ordner und Kennung der Datei.
      return `${String(d.mcp ?? "")} · ${String(d.client ?? "")}: ${String(d.path ?? d.object ?? "Datei")}${refsText(d.refs)} ${what}${bytes} (${outcome})`;
    }
    case "source.probed":
      return `${PROBE_TEXT[String(d.outcome)] ?? ""}${Array.isArray(d.found) && d.found.length ? `: ${d.found.join(", ")}` : ""}`;
    case "source.access_changed":
    case "source.access_requested":
    case "source.access_approved":
      return `${String(d.source ?? "")}: ${ACCESS_TEXT[String(d.from)] ?? ""} → ${ACCESS_TEXT[String(d.to)] ?? ""}${d.withoutSecondPerson ? " (ohne zweite Person)" : ""}`;
    case "rules.changed": {
      const changes = (d.changes ?? {}) as Record<string, { from: unknown; to: unknown }>;
      const show = (value: unknown) => (typeof value === "boolean" ? (value ? "an" : "aus") : Array.isArray(value) ? value.join(",") : String(value));
      return Object.entries(changes)
        .map(([key, change]) => `${RULE_TEXT[key] ?? key}: ${show(change.from)} → ${show(change.to)}`)
        .join(" · ");
    }
    case "emergency.started":
    case "emergency.ended": {
      const scope = `${SCOPE_TEXT[String(d.scope)] ?? ""}${typeof d.target === "string" ? `: ${d.target}` : ""}`;
      const revoked = typeof d.revokedConnections === "number" && d.revokedConnections > 0 ? `, ${d.revokedConnections} Verbindungen getrennt` : "";
      return `${scope}${typeof d.reason === "string" ? ` · ${d.reason}` : ""}${revoked}`;
    }
    case "mcp.connected":
    case "mcp.disconnected":
    case "mcp.network_blocked":
      return `${String(d.mcp ?? "")}${d.client ? ` · ${String(d.client)}` : ""}`;
    case "alarm.triggered":
      return `${String(d.ruleLabel ?? "")} · ${String(d.subject ?? "")}: ${String(d.measured ?? "")} → ${alarmActions(d.actions)}`;
    case "alarm.all_clear":
      return `${String(d.subject ?? "")} wieder ${d.health === "green" ? "🟢" : "🟡"}${d.recipients ? `, E-Mail an ${String(d.recipients)}` : ""}`;
    case "alarm_rule.changed": {
      const changes = (d.changes ?? {}) as Record<string, { from: unknown; to: unknown }>;
      const show = (value: unknown) => (typeof value === "boolean" ? (value ? "an" : "aus") : Array.isArray(value) ? value.join(", ") : String(value ?? "–"));
      return `${String(d.ruleLabel ?? "")}: ${Object.entries(changes).map(([key, change]) => `${ALARM_FIELDS[key] ?? key} ${show(change.from)} → ${show(change.to)}`).join(" · ")}`;
    }
    case "task.created":
    case "task.retriggered":
      return `${ALARM_RULES[String(d.rule)] ?? ""}: ${String(d.subject ?? "")}`;
    case "task.done":
      return `${String(d.title ?? "")} · ${String(d.note ?? "")}${Array.isArray(d.stillLocked) ? ` (bleibt gesperrt: ${(d.stillLocked as string[]).join(", ")})` : ""}`;
    case "notification.failed":
      return `${CHANNELS[String(d.channel)] ?? ""} an ${String(d.recipient ?? "")} nach ${String(d.attempts ?? "")} Versuchen: ${String(d.error ?? "")}${d.fallback ? " → stattdessen E-Mail" : ""}`;
    case "notifications.email_test":
    case "notifications.sms_test":
      return `an ${String(d.to ?? "")}: ${d.ok ? "angenommen" : String(d.result ?? "")}`;
    case "notifications.email_saved":
      return `${String(d.host ?? "")}:${String(d.port ?? "")} (${String(d.security ?? "").toUpperCase()}), Absender ${String(d.fromAddress ?? "")}`;
    case "notifications.collect_changed":
      return `${String(d.from ?? "keine")} → ${String(d.to ?? "keine")}`;
    case "mcp.alarm_overrides_changed":
      return `${String(d.mcp ?? "")} (${String(d.user ?? "")})`;
    case "user.link_emailed":
      return `${String(d.user ?? "")} (${String(d.email ?? "")})`;
    case "audit.month_deleted":
      return `${String(d.month ?? "")}: ${entries(d.entries)}, Frist ${String(d.retentionDays ?? "")} Tage`;
    case "audit.exported":
      return `${d.scope === "own" ? "eigenes Protokoll" : "Protokoll"} als ${String(d.format ?? "").toUpperCase()}, ${entries(d.entries)}${d.from || d.to ? `, ${String(d.from ?? "Anfang")} bis ${String(d.to ?? "heute")}` : ""}`;
    case "retention.requested":
    case "retention.changed":
    case "retention.approved":
    case "retention.discarded":
      return `${String(d.from ?? "")} → ${String(d.to ?? "")} Tage${typeof d.reason === "string" ? ` · ${d.reason}` : ""}${d.withoutReviewer ? " (ohne Prüfer)" : ""}`;
    case "reviewers.notified":
      return `${d.kind === "waiting" ? "wartet auf Freigabe" : "Freigabe ohne zweite Person"} (${String(d.occasion ?? "")}): ${String(d.recipients ?? 0)} Prüfer${d.status === "not_configured" ? ", nicht gesendet: kein E-Mail-Versand eingerichtet" : ""}`;
    case "source.responsible_changed":
      return `${String(d.source ?? "")}: ${String(d.from ?? "niemand")} → ${String(d.to ?? "niemand")}`;
    case "security.access_reviewed":
      return d.people === 1 ? "1 Person" : `${String(d.people ?? "")} Personen`;
    case "security.answered":
      return `Frage ${String(d.number ?? "")}: ${String(d.question ?? "")} → ${String(d.answer ?? "")}`;
    case "mcp.disabled":
      return `${String(d.mcp ?? "")}${d.automatic ? ` · automatisch durch Regel „${ALARM_RULES[String(d.rule)] ?? ""}“` : ""}`;
    case "mcp.enabled":
    case "mcp.enable_requested":
      return `${String(d.mcp ?? "")}${typeof d.reason === "string" ? ` · ${d.reason}` : ""}${d.withoutSecondPerson ? " (ohne zweite Person)" : ""}`;
  }
  if (entry.action === "source.synced" && d.personal && typeof d.personal === "object") {
    const p = d.personal as { added?: number; missing?: number };
    const parts = [p.added ? `${p.added} persönliche Ordner neu` : "", p.missing ? `${p.missing} persönliche Ordner verschwunden` : ""].filter(Boolean);
    if (parts.length) return `${String(d.source ?? "")} · ${parts.join(", ")}`;
  }
  if (typeof d.mcp === "string") return d.mcp;
  if (typeof d.source === "string") return d.source;
  if (typeof d.user === "string") return d.user;
  return Object.keys(d).length ? JSON.stringify(d) : "";
}

/** Kennungen in der Quelle, z.B. „ [fileid:4711]“. */
function refsText(refs: unknown): string {
  return Array.isArray(refs) && refs.length ? ` [${refs.join(", ")}]` : "";
}

/** Kurzer Text für den Vorgang, unbekannte Kennungen roh. */
export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function entries(value: unknown): string {
  const n = typeof value === "number" ? value : 0;
  return n === 1 ? "1 Eintrag" : `${n} Einträge`;
}

/** Ergebnis eines MCP-Aufrufs: erlaubt, abgelehnt mit Grund, Fehler. Bei anderen Einträgen leer. */
export function outcomeText(entry: AuditTextEntry): string {
  const d = entry.details;
  if (entry.action !== "mcp.tool_call") return "";
  const reason = REASONS_MCP[String(d.reason)] ?? (d.reason ? String(d.reason) : "");
  const truncated = d.truncated ? " (gekürzt)" : "";
  if (d.outcome === "allowed") return `erlaubt${truncated}`;
  return d.outcome === "blocked" ? `abgelehnt: ${reason}` : `Fehler: ${reason}`;
}
