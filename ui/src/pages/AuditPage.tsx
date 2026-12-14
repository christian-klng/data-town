import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Stack, Table, Text, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, formatDateTime, ROLE_LABELS, type AuditEntry, type Role } from "../api";
import { navigate, useLocation } from "../router";

const ACTION_LABELS: Record<string, string> = {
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
  "source.renamed": "Quelle umbenannt",
  "source.deleted": "Quelle entfernt",
  "source.synced": "Quelle synchronisiert",
  "source.access_changed": "Einstellung der Quelle geändert",
  "source.access_requested": "⚡ für Quelle angefragt",
  "source.access_approved": "⚡ für Quelle freigegeben",
  "source.access_discarded": "Anfrage ⚡ verworfen",
  "object.classified": "Objekt eingestuft",
  "grant.changed": "Recht geändert",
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
  "system.restore": "Backup eingespielt",
};

const ALARM_RULES: Record<string, string> = {
  unusual_queries: "Ungewöhnlich viele Abfragen",
  personal_queries: "Viele Abfragen auf 🟡 Daten",
  failed_logins: "Mehrere fehlgeschlagene Logins",
  source_red: "Quelle steht auf 🔴",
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
  emergency_stop: "Not-Aus",
  outside_working_hours: "außerhalb der Arbeitszeit",
  write_limit: "Schreiblimit erreicht",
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

const CATEGORY_COLORS: Record<AuditEntry["category"], string> = { login: "blue", admin: "grape", mcp: "brand", system: "gray" };
const CATEGORY_LABELS: Record<AuditEntry["category"], string> = { login: "Anmeldung", admin: "Admin", mcp: "MCP", system: "System" };

interface ChainCheck {
  ok: boolean;
  checked: number;
  brokenAtId: number | null;
}

const REASONS: Record<string, string> = {
  invalid: "E-Mail oder Passwort falsch",
  second_factor: "falscher Code (zweiter Faktor)",
  locked: "gesperrt nach Fehlversuchen",
  inactive: "Zugang deaktiviert",
  completed: "Einrichtung schon abgeschlossen",
};

/** Details lesbar machen, Rollen und Gründe übersetzen. */
function describe(entry: AuditEntry): string {
  const d = entry.details;
  const role = (value: unknown) => ROLE_LABELS[value as Role] ?? String(value ?? "");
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
    case "account.password_set":
      return typeof d.via === "string" ? `über ${d.via}` : "";
    case "object.classified":
      return `${String(d.source ?? "")} / ${String(d.object ?? "")}: ${CLASS_LABELS[String(d.from)] ?? ""} → ${d.inherited ? "geerbt " : ""}${CLASS_LABELS[String(d.to)] ?? ""}`;
    case "grant.changed":
      return `${String(d.user ?? "")} · ${String(d.source ?? "")} / ${String(d.object ?? "")}: ${rights(d.from)} → ${d.inherit ? "geerbt: " : ""}${rights(d.to)}${d.exception ? " (Ausnahme)" : ""}${d.selfGranted ? " (selbst vergeben)" : ""}`;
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
      const target = typeof d.object === "string" ? ` · ${d.object}` : "";
      const reason = REASONS_MCP[String(d.reason)] ?? String(d.reason ?? "");
      const outcome = d.outcome === "allowed" ? "erlaubt" : d.outcome === "blocked" ? `abgelehnt: ${reason}` : `Fehler: ${reason}`;
      return `${String(d.mcp ?? "")} · ${String(d.client ?? "")}: ${String(d.tool ?? "")}${target} (${outcome})`;
    }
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

export function AuditPage() {
  const { search } = useLocation();
  const subject = search.get("betroffen");
  const from = search.get("von");
  const to = search.get("bis");
  const label = search.get("titel");
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [category, setCategory] = useState("all");
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [chain, setChain] = useState<ChainCheck | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (beforeId?: number) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ limit: "50" });
        if (beforeId) params.set("beforeId", String(beforeId));
        if (category !== "all") params.set("category", category);
        if (subject) params.set("subject", subject);
        if (from) params.set("from", from);
        if (to) params.set("to", to);
        const { entries: page } = await api.get<{ entries: AuditEntry[] }>(`/api/audit?${params}`);
        setEntries((current) => (beforeId ? [...current, ...page] : page));
        setHasMore(page.length === 50);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [category, subject, from, to],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.get<ChainCheck>("/api/audit/verify").then(setChain).catch(() => setChain(null));
  }, []);

  return (
    <Stack>
      <Title order={2}>Protokoll</Title>
      <Text size="sm" c="dimmed">
        Alle Anmeldungen und Änderungen durch Admins. Einträge lassen sich nicht ändern oder löschen.
      </Text>
      {chain &&
        (chain.ok ? (
          <Alert color="green" variant="light">
            Protokoll unverändert: {chain.checked} Einträge geprüft.
          </Alert>
        ) : (
          <Alert color="red" title="Protokoll beschädigt">
            Die Prüfkette ist ab Eintrag {chain.brokenAtId} unterbrochen. Einträge wurden verändert oder entfernt.
          </Alert>
        ))}
      {error && <Alert color="red">{error}</Alert>}
      {(subject || from) && (
        <Alert variant="light" color="brand" p="xs">
          <Group gap="sm">
            <Text size="sm">
              Gefiltert{label ? ` auf ${label}` : ""}
              {from ? `, ${formatDateTime(from)} bis ${formatDateTime(to)}` : ""}.
            </Text>
            <Button size="compact-xs" variant="subtle" onClick={() => navigate("/protokoll")}>
              Filter aufheben
            </Button>
          </Group>
        </Alert>
      )}
      <SegmentedControl
        w="fit-content"
        value={category}
        onChange={setCategory}
        data={[
          { value: "all", label: "Alle" },
          { value: "login", label: "Anmeldungen" },
          { value: "admin", label: "Admin" },
          { value: "mcp", label: "MCP" },
          { value: "system", label: "System" },
        ]}
      />
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Zeit</Table.Th>
            <Table.Th>Art</Table.Th>
            <Table.Th>Ereignis</Table.Th>
            <Table.Th>Wer</Table.Th>
            <Table.Th>Details</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {entries.map((entry) => (
            <Table.Tr key={entry.id}>
              <Table.Td style={{ whiteSpace: "nowrap" }}>{formatDateTime(entry.at)}</Table.Td>
              <Table.Td miw={120}>
                <Badge size="sm" variant="light" color={CATEGORY_COLORS[entry.category]} style={{ overflow: "visible" }}>
                  {CATEGORY_LABELS[entry.category]}
                </Badge>
              </Table.Td>
              <Table.Td>{ACTION_LABELS[entry.action] ?? <Code>{entry.action}</Code>}</Table.Td>
              <Table.Td>{entry.actorLabel}</Table.Td>
              <Table.Td>
                <Text size="sm">{describe(entry)}</Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Group>
        {loading && <Loader size="sm" />}
        {!loading && hasMore && entries.length > 0 && (
          <Button variant="light" onClick={() => void load(entries[entries.length - 1]?.id)}>
            Ältere Einträge laden
          </Button>
        )}
      </Group>
    </Stack>
  );
}
