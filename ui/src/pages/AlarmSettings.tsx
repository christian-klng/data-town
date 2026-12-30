import { Alert, Anchor, Badge, Button, Checkbox, Group, Loader, NumberInput, PasswordInput, SegmentedControl, Stack, Switch, Table, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useState } from "react";
import { ALARM_ACTION_LABELS, api, ApiError, formatDateTime, type AlarmAction, type AlarmOverrides, type AlarmRule, type NotificationSettings } from "../api";
import { navigate } from "../router";

/**
 * Blöcke „Alarmregeln“ und „Benachrichtigungen“ auf der Seite „Regeln“ (KONZEPT.md, Abschnitt 9). Admins bedienen,
 * Prüfer lesen. Die SMTP-Maske gibt es auch als übersprungbaren Schritt im Einrichtungsassistenten.
 */

const errorText = (err: unknown) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err));

// ---- Alarmregeln ----------------------------------------------------------------------------------------------

interface McpOverrideRow {
  mcpId: string;
  mcp: string;
  user: string;
  overrides: AlarmOverrides;
}

const RULE_HELP: Record<AlarmRule["rule"], string> = {
  unusual_queries: "Pro MCP und Stunde, verglichen mit dem Durchschnitt der Stunden mit Aktivität in den letzten 14 Tagen.",
  personal_queries: "Aufrufe auf 🟡 Daten pro MCP und Stunde. Das eigene Postfach zählt nicht mit.",
  failed_logins: "Pro Konto. „MCPs sperren“ sperrt alle aktiven MCPs der Person; das Konto bleibt aktiv.",
  source_red: "Beim Wechsel auf 🔴. Ist die Quelle wieder 🟢 oder 🟡, kommt eine Entwarnung per E-Mail.",
};

export function AlarmRulesSection({ canEdit, emailReady }: { canEdit: boolean; emailReady: boolean | null }) {
  const [rules, setRules] = useState<AlarmRule[] | null>(null);
  const [overrides, setOverrides] = useState<McpOverrideRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.get<{ rules: AlarmRule[]; overrides: McpOverrideRow[] }>("/api/admin/alarm-rules");
      setRules(result.rules);
      setOverrides(result.overrides);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section>
      <Text fw={600} size="lg">
        Alarmregeln
      </Text>
      <Text size="sm" c="dimmed" mb="md">
        Der Hintergrunddienst prüft jede Minute das Protokoll. Pro Regel und Betroffenem gibt es höchstens einen Alarm in 24 Stunden. Jede automatische Sperre legt
        eine Aufgabe an; wieder einschalten nur durch einen Admin mit Begründung. Alarme gehen an alle aktiven Admins.
      </Text>
      {emailReady === false && (
        <Alert color="yellow" variant="light" mb="md">
          Kein E-Mail-Versand eingerichtet: Alarme sperren und legen Aufgaben an, aber niemand bekommt eine Nachricht. Unten unter „Benachrichtigungen“ einrichten.
        </Alert>
      )}
      {error && <Alert color="red">{error}</Alert>}
      {!rules ? (
        <Loader size="sm" />
      ) : (
        <Stack gap="sm" maw={720}>
          {rules.map((rule) => (
            <RuleCard key={rule.rule} rule={rule} canEdit={canEdit} onSaved={load} />
          ))}
          {overrides.length > 0 && (
            <div>
              <Text size="sm" fw={600} mt="sm" mb={4}>
                Abweichungen pro MCP
              </Text>
              <Table verticalSpacing={4} fz="sm">
                <Table.Tbody>
                  {overrides.map((row) => (
                    <Table.Tr key={row.mcpId}>
                      <Table.Td>
                        {row.mcp} <Text span c="dimmed" size="sm">({row.user})</Text>
                      </Table.Td>
                      <Table.Td>{describeOverrides(row.overrides, rules)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
              <Text size="xs" c="dimmed">
                Einstellen im Personen-Popup unter „Zugriff ändern“.
              </Text>
            </div>
          )}
        </Stack>
      )}
    </section>
  );
}

function describeOverrides(overrides: AlarmOverrides, rules: AlarmRule[]): string {
  return Object.entries(overrides)
    .map(([id, override]) => {
      const label = rules.find((rule) => rule.rule === id)?.label ?? id;
      if (!override) return "";
      if (!override.enabled) return `${label}: aus`;
      return id === "unusual_queries"
        ? `${label}: ab ${override.threshold}× Durchschnitt${override.minimum ? `, mindestens ${override.minimum}` : ""}`
        : `${label}: mehr als ${override.threshold} pro Stunde`;
    })
    .filter(Boolean)
    .join(" · ");
}

function RuleCard({ rule, canEdit, onSaved }: { rule: AlarmRule; canEdit: boolean; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState(rule);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(rule), [rule]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(rule);

  const save = async () => {
    setBusy(true);
    try {
      const result = await api.put<{ switchedOff: boolean }>(`/api/admin/alarm-rules/${rule.rule}`, {
        enabled: draft.enabled,
        threshold: draft.threshold,
        minimum: draft.minimum,
        windowMinutes: draft.windowMinutes,
        actions: draft.actions,
      });
      notifications.show({
        color: result.switchedOff ? "yellow" : "brand",
        message: result.switchedOff ? `„${rule.label}“ ist ohne Aktion ausgeschaltet.` : `„${rule.label}“ gespeichert.`,
      });
      await onSaved();
    } catch (err) {
      notifications.show({ color: "red", message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const toggleAction = (action: AlarmAction, on: boolean) =>
    setDraft({ ...draft, actions: on ? [...draft.actions, action].filter((value, index, all) => all.indexOf(value) === index) : draft.actions.filter((value) => value !== action) });

  return (
    <div className="dt-rule-card" style={{ border: "1px solid var(--dt-border)", borderRadius: 8, padding: "12px 14px", opacity: draft.enabled ? 1 : 0.7 }}>
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <div>
          <Text fw={600}>{rule.label}</Text>
          <Text size="xs" c="dimmed">
            {RULE_HELP[rule.rule]}
          </Text>
        </div>
        <Switch checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.currentTarget.checked })} disabled={!canEdit} aria-label={`${rule.label} an`} />
      </Group>
      <Group gap="md" mt="sm" align="flex-end">
        {rule.rule === "unusual_queries" && (
          <>
            <NumberInput label="mehr als × Durchschnitt" min={1} max={1000} w={200} value={draft.threshold ?? 5} onChange={(value) => typeof value === "number" && setDraft({ ...draft, threshold: value })} disabled={!canEdit} />
            <NumberInput label="und mindestens pro Stunde" min={1} max={100000} w={220} value={draft.minimum ?? 100} onChange={(value) => typeof value === "number" && setDraft({ ...draft, minimum: value })} disabled={!canEdit} />
          </>
        )}
        {rule.rule === "personal_queries" && (
          <NumberInput label="mehr als pro Stunde" min={1} max={100000} w={170} value={draft.threshold ?? 100} onChange={(value) => typeof value === "number" && setDraft({ ...draft, threshold: value })} disabled={!canEdit} />
        )}
        {rule.rule === "failed_logins" && (
          <>
            <NumberInput label="Fehlversuche" min={1} max={1000} w={130} value={draft.threshold ?? 5} onChange={(value) => typeof value === "number" && setDraft({ ...draft, threshold: value })} disabled={!canEdit} />
            <NumberInput label="in Minuten" min={1} max={1440} w={110} value={draft.windowMinutes} onChange={(value) => typeof value === "number" && setDraft({ ...draft, windowMinutes: value })} disabled={!canEdit} />
          </>
        )}
      </Group>
      <Group gap="lg" mt="sm">
        {rule.allowedActions.map((action) => (
          <Checkbox
            key={action}
            label={ALARM_ACTION_LABELS[action]}
            checked={draft.actions.includes(action)}
            onChange={(event) => toggleAction(action, event.currentTarget.checked)}
            disabled={!canEdit}
          />
        ))}
      </Group>
      <Group justify="space-between" mt="xs">
        <Text size="xs" c="dimmed">
          {rule.updatedByLabel ? `Zuletzt geändert ${formatDateTime(rule.updatedAt)} von ${rule.updatedByLabel}` : "Standardwerte"}
        </Text>
        {canEdit && dirty && (
          <Group gap="xs">
            <Button size="compact-sm" variant="subtle" onClick={() => setDraft(rule)}>
              Verwerfen
            </Button>
            <Button size="compact-sm" onClick={() => void save()} loading={busy}>
              Speichern
            </Button>
          </Group>
        )}
      </Group>
    </div>
  );
}

// ---- Benachrichtigungen ---------------------------------------------------------------------------------------

export function NotificationsSection({ canEdit, onChange }: { canEdit: boolean; onChange?: (settings: NotificationSettings) => void }) {
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback(
    (next: NotificationSettings) => {
      setSettings(next);
      onChange?.(next);
    },
    [onChange],
  );

  useEffect(() => {
    api
      .get<{ notifications: NotificationSettings }>("/api/admin/notifications")
      .then((result) => apply(result.notifications))
      .catch((err) => setError(errorText(err)));
  }, [apply]);

  return (
    <section>
      <Text fw={600} size="lg">
        Benachrichtigungen
      </Text>
      <Text size="sm" c="dimmed" mb="md">
        Alarme gehen an alle aktiven Admins, Prüfer bekommen keine. Die betroffene Person erfährt per E-Mail, wenn ihr MCP gesperrt wurde. Die Nachrichten
        enthalten nie Inhalte, Objektnamen oder Parameter.
      </Text>
      {error && <Alert color="red">{error}</Alert>}
      {!settings ? (
        <Loader size="sm" />
      ) : !canEdit ? (
        <Stack gap={4}>
          <Text size="sm">E-Mail-Versand: {settings.email.configured ? "eingerichtet" : "nicht eingerichtet"}</Text>
          <Text size="sm">SMS: {settings.sms.configured ? "eingerichtet" : "nicht eingerichtet"}</Text>
        </Stack>
      ) : (
        <Stack gap="xl" maw={560}>
          <SmtpForm settings={settings} onSaved={apply} />
          <CollectForm settings={settings} onSaved={apply} />
          <SmsForm settings={settings} onSaved={apply} />
        </Stack>
      )}
    </section>
  );
}

const DEFAULT_PORT = { tls: 465, starttls: 587, none: 25 } as const;

export function SmtpForm({ settings, onSaved }: { settings: NotificationSettings; onSaved: (settings: NotificationSettings) => void }) {
  const email = settings.email;
  const [host, setHost] = useState(email.host ?? "");
  const [security, setSecurity] = useState<"tls" | "starttls" | "none">(email.security ?? "starttls");
  const [port, setPort] = useState<number>(email.port ?? 587);
  const [user, setUser] = useState(email.user ?? "");
  const [password, setPassword] = useState("");
  const [fromAddress, setFromAddress] = useState(email.fromAddress ?? "");
  const [fromName, setFromName] = useState(email.fromName ?? "Data Town");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Das gespeicherte Passwort gilt nur für den Server und Benutzer, zu dem es gehört.
  const keepsPassword =
    email.hasPassword && host.trim() === email.host && port === email.port && security === email.security && user.trim() === email.user;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("save");
    setError(null);
    try {
      const result = await api.put<{ notifications: NotificationSettings }>("/api/admin/notifications/email", {
        host: host.trim(),
        port,
        security,
        user: user.trim() || null,
        password: password || null,
        fromAddress: fromAddress.trim(),
        fromName: fromName.trim() || "Data Town",
      });
      setPassword("");
      onSaved(result.notifications);
      notifications.show({ color: "brand", message: "Verbindung geprüft und E-Mail-Versand gespeichert." });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy("test");
    setError(null);
    try {
      const result = await api.post<{ to: string }>("/api/admin/notifications/email/test");
      notifications.show({ color: "brand", message: `Test-Mail an ${result.to} verschickt.` });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!window.confirm("E-Mail-Versand entfernen? Alarme gehen dann nicht mehr per E-Mail raus.")) return;
    setBusy("remove");
    try {
      onSaved((await api.delete<{ notifications: NotificationSettings }>("/api/admin/notifications/email")).notifications);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <form onSubmit={save}>
      <Stack gap="sm">
        <Group gap="xs">
          <Text fw={600}>E-Mail-Versand</Text>
          {email.configured ? (
            <Badge color="green" variant="light" size="sm">
              eingerichtet
            </Badge>
          ) : (
            <Badge color="yellow" variant="light" size="sm">
              nicht eingerichtet
            </Badge>
          )}
        </Group>
        <Text size="sm" c="dimmed">
          Über den Mailserver Ihrer Firma. Vor dem Speichern prüft Data Town die Verbindung und die Anmeldung.
          {email.checkedAt ? ` Zuletzt geprüft ${formatDateTime(email.checkedAt)}.` : ""}
        </Text>
        <Group gap="sm" align="flex-end" wrap="nowrap">
          <TextInput label="Server" placeholder="smtp.firma.de" required value={host} onChange={(e) => setHost(e.currentTarget.value)} style={{ flex: 1 }} />
          <NumberInput label="Port" min={1} max={65535} w={100} value={port} onChange={(value) => typeof value === "number" && setPort(value)} />
        </Group>
        <div>
          <Text size="sm" fw={500} mb={4}>
            Verschlüsselung
          </Text>
          <SegmentedControl
            value={security}
            onChange={(value) => {
              const next = value as "tls" | "starttls";
              if (port === DEFAULT_PORT[security]) setPort(DEFAULT_PORT[next]);
              setSecurity(next);
            }}
            data={[
              { value: "starttls", label: "STARTTLS (587)" },
              { value: "tls", label: "TLS (465)" },
              ...(security === "none" ? [{ value: "none", label: "ohne (nur Test)" }] : []),
            ]}
          />
        </div>
        <TextInput label="Benutzer" description="Leer lassen, wenn der Server keine Anmeldung verlangt." value={user} onChange={(e) => setUser(e.currentTarget.value)} autoComplete="off" />
        {user.trim() && (
          <PasswordInput
            label="Passwort"
            required={email.hasPassword && !keepsPassword}
            description={keepsPassword ? "Leer lassen = bisheriges Passwort behalten." : "Wird verschlüsselt gespeichert und nie wieder angezeigt."}
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
            autoComplete="new-password"
          />
        )}
        <Group gap="sm" grow>
          <TextInput label="Absender-Adresse" placeholder="data-town@firma.de" required value={fromAddress} onChange={(e) => setFromAddress(e.currentTarget.value)} />
          <TextInput label="Absender-Name" value={fromName} onChange={(e) => setFromName(e.currentTarget.value)} />
        </Group>
        {error && <Alert color="red">{error}</Alert>}
        <Group>
          <Button type="submit" loading={busy === "save"} disabled={busy !== null && busy !== "save"}>
            Prüfen und speichern
          </Button>
          {email.configured && (
            <>
              <Button variant="default" onClick={() => void test()} loading={busy === "test"} disabled={busy !== null && busy !== "test"}>
                Test-Mail an mich
              </Button>
              <Button variant="subtle" color="red" onClick={() => void remove()} loading={busy === "remove"}>
                Entfernen
              </Button>
            </>
          )}
        </Group>
      </Stack>
    </form>
  );
}

function CollectForm({ settings, onSaved }: { settings: NotificationSettings; onSaved: (settings: NotificationSettings) => void }) {
  const [address, setAddress] = useState(settings.collectAddress ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = (address.trim() || null) !== settings.collectAddress;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api.put<{ notifications: NotificationSettings }>("/api/admin/notifications/collect", { address: address.trim() || null });
      onSaved(result.notifications);
      notifications.show({ color: "brand", message: "Sammeladresse gespeichert." });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save}>
      <Stack gap="sm">
        <Text fw={600}>Sammeladresse</Text>
        <TextInput
          label="Zusätzlich an"
          description="Freiwillig, z.B. die IT oder ein Dienstleister. Bekommt jeden Alarm per E-Mail zusätzlich zu den Admins."
          placeholder="it@firma.de"
          value={address}
          onChange={(e) => setAddress(e.currentTarget.value)}
        />
        {error && <Alert color="red">{error}</Alert>}
        {dirty && (
          <Group>
            <Button type="submit" size="compact-sm" loading={busy}>
              Speichern
            </Button>
          </Group>
        )}
      </Stack>
    </form>
  );
}

function SmsForm({ settings, onSaved }: { settings: NotificationSettings; onSaved: (settings: NotificationSettings) => void }) {
  const sms = settings.sms;
  const [apiKey, setApiKey] = useState("");
  const [sender, setSender] = useState(sms.sender ?? "DataTown");
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("save");
    setError(null);
    try {
      const result = await api.put<{ notifications: NotificationSettings; balance: number | null }>("/api/admin/notifications/sms", {
        provider: "seven",
        apiKey: apiKey.trim() || null,
        sender: sender.trim() || "DataTown",
      });
      setApiKey("");
      onSaved(result.notifications);
      notifications.show({
        color: "brand",
        message: result.balance !== null ? `SMS eingerichtet. Guthaben: ${result.balance.toLocaleString("de-DE", { style: "currency", currency: "EUR" })}` : "SMS eingerichtet.",
      });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy("test");
    setError(null);
    try {
      const result = await api.post<{ to: string }>("/api/admin/notifications/sms/test");
      notifications.show({ color: "brand", message: `Test-SMS an ${result.to} verschickt.` });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!window.confirm("SMS-Konto entfernen? Alarme gehen dann per E-Mail raus.")) return;
    setBusy("remove");
    try {
      onSaved((await api.delete<{ notifications: NotificationSettings }>("/api/admin/notifications/sms")).notifications);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <form onSubmit={save}>
      <Stack gap="sm">
        <Group gap="xs">
          <Text fw={600}>SMS</Text>
          {sms.configured ? (
            <Badge color="green" variant="light" size="sm">
              eingerichtet
            </Badge>
          ) : (
            <Badge color="gray" variant="light" size="sm">
              nicht eingerichtet
            </Badge>
          )}
        </Group>
        <Text size="sm" c="dimmed">
          Freiwillig, über ein eigenes Konto bei seven.io. SMS bekommen nur Admins mit Handynummer (unter{" "}
          <Anchor size="sm" href="/konto" onClick={(e) => { e.preventDefault(); navigate("/konto"); }}>
            Mein Konto
          </Anchor>
          ). Ohne Nummer, ohne SMS-Konto oder wenn die SMS scheitert, kommt die Nachricht per E-Mail. Höchstens 20 SMS am Tag.
        </Text>
        <PasswordInput
          label="API-Schlüssel"
          description={sms.configured ? "Leer lassen = bisherigen Schlüssel behalten." : "Wird beim Speichern mit einer Guthaben-Abfrage geprüft."}
          value={apiKey}
          onChange={(e) => setApiKey(e.currentTarget.value)}
          autoComplete="off"
          required={!sms.configured}
        />
        <TextInput label="Absenderkennung" description="Höchstens 11 Buchstaben und Ziffern." value={sender} onChange={(e) => setSender(e.currentTarget.value)} maw={240} />
        {error && <Alert color="red">{error}</Alert>}
        <Group>
          <Button type="submit" loading={busy === "save"} disabled={busy !== null && busy !== "save"}>
            Prüfen und speichern
          </Button>
          {sms.configured && (
            <>
              <Button variant="default" onClick={() => void test()} loading={busy === "test"} disabled={busy !== null && busy !== "test"}>
                Test-SMS an mich
              </Button>
              <Button variant="subtle" color="red" onClick={() => void remove()} loading={busy === "remove"}>
                Entfernen
              </Button>
            </>
          )}
        </Group>
      </Stack>
    </form>
  );
}
