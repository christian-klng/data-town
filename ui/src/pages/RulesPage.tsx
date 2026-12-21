import { Alert, Badge, Button, Center, Checkbox, Group, Loader, NumberInput, Select, Stack, Table, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, formatDateTime, type EmergencyStop, type Me, type NotificationSettings, type Retention, type RuleSettings } from "../api";
import { HoursInput } from "../city/McpEditor";
import { useCity } from "../shell";
import { AlarmRulesSection, NotificationsSection } from "./AlarmSettings";

/**
 * Seite „Regeln“ (KONZEPT.md, Abschnitte 9, 11 und 14): globale Sperrregeln, Alarmregeln, Benachrichtigungen
 * (Admins bedienen, Prüfer lesen) und die Geschichte des Not-Aus. Abweichungen pro MCP stehen in seiner Zeile im Personen-Popup.
 */

const TIMEZONES = ["Europe/Berlin", "Europe/Vienna", "Europe/Zurich", "Europe/London", "UTC"];
const SCOPE_LABELS: Record<EmergencyStop["scope"], string> = { global: "Global", source: "Quelle", user: "Person" };

type RuleInput = Omit<RuleSettings, "updatedAt" | "updatedByLabel">;

export function RulesPage({ me }: { me: Me }) {
  const canEdit = me.user.role === "admin";
  const [rules, setRules] = useState<RuleSettings | null>(null);
  const [draft, setDraft] = useState<RuleInput | null>(null);
  const [stops, setStops] = useState<{ active: EmergencyStop[]; history: EmergencyStop[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [emailReady, setEmailReady] = useState<boolean | null>(null);
  const onNotifications = useCallback((settings: NotificationSettings) => setEmailReady(settings.email.configured), []);
  const { city } = useCity();
  // Not-Aus wird auch außerhalb dieser Seite ausgelöst und aufgehoben (Band, Popups): dann die Geschichte neu laden.
  const stopKey = city
    ? [city.emergency.global?.id, ...city.sources.map((source) => source.stop?.id), ...city.residents.map((resident) => resident.stop?.id)]
        .filter(Boolean)
        .join(",")
    : "";

  const load = useCallback(async () => {
    try {
      const [ruleResult, stopResult] = await Promise.all([
        api.get<{ rules: RuleSettings }>("/api/admin/rules"),
        api.get<{ active: EmergencyStop[]; history: EmergencyStop[] }>("/api/admin/emergency"),
      ]);
      setRules(ruleResult.rules);
      const { updatedAt: _at, updatedByLabel: _by, ...input } = ruleResult.rules;
      setDraft(input);
      setStops(stopResult);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, stopKey]);

  if (error) return <Alert color="red">{error}</Alert>;
  if (!rules || !draft || !stops) {
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.put("/api/admin/rules", draft);
      notifications.show({ color: "brand", message: "Regeln gespeichert. Sie gelten ab dem nächsten Aufruf." });
      await load();
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const set = (patch: Partial<RuleInput>) => setDraft({ ...draft, ...patch });

  return (
    <Stack gap="xl">
      <section>
        <Text fw={600} size="lg">
          Sperrregeln
        </Text>
        <Text size="sm" c="dimmed" mb="md">
          Gelten für alle MCPs. Pro MCP gibt es nur strengere Abweichungen (im Personen-Popup unter „Zugriff ändern“). Es gilt immer der strengste Wert.
          {rules.updatedByLabel ? ` Zuletzt geändert ${formatDateTime(rules.updatedAt)} von ${rules.updatedByLabel}.` : ""}
        </Text>
        <form onSubmit={save}>
          <Stack gap="md" maw={560}>
            <NumberInput
              label="Höchstens Datensätze pro Abfrage"
              description="Mehr wird gekürzt, die KI erfährt es („Gekürzt auf X von N Einträgen“)."
              min={1}
              max={1000}
              value={draft.maxRecords}
              onChange={(value) => typeof value === "number" && set({ maxRecords: value })}
              disabled={!canEdit}
            />
            <NumberInput
              label="Höchstens Schreibvorgänge pro Stunde und MCP"
              description="✏️ und ⚡ zählen gemeinsam, über die letzten 60 Minuten. 0 sperrt das Schreiben ganz."
              min={0}
              max={10000}
              value={draft.maxWritesPerHour}
              onChange={(value) => typeof value === "number" && set({ maxWritesPerHour: value })}
              disabled={!canEdit}
            />
            <Checkbox
              label="Zugriff nur zu Arbeitszeiten"
              description="Außerhalb sind alle Aufrufe gesperrt, auch das Lesen."
              checked={draft.workingHoursEnabled}
              onChange={(event) => set({ workingHoursEnabled: event.currentTarget.checked })}
              disabled={!canEdit}
            />
            {draft.workingHoursEnabled && (
              <HoursInput
                value={{ days: draft.workingDays, start: draft.workingStart, end: draft.workingEnd }}
                onChange={(hours) => set({ workingDays: hours.days, workingStart: hours.start, workingEnd: hours.end })}
                disabled={!canEdit}
              />
            )}
            <Select
              label="Zeitzone"
              data={TIMEZONES.includes(draft.timezone) ? TIMEZONES : [draft.timezone, ...TIMEZONES]}
              value={draft.timezone}
              onChange={(value) => value && set({ timezone: value })}
              allowDeselect={false}
              disabled={!canEdit}
              w={240}
            />
            {canEdit && (
              <Group>
                <Button type="submit" loading={busy}>
                  Speichern
                </Button>
              </Group>
            )}
          </Stack>
        </form>
      </section>

      <AlarmRulesSection canEdit={canEdit} emailReady={emailReady} />

      <RetentionSection me={me} />

      <NotificationsSection canEdit={canEdit} onChange={onNotifications} />

      <section>
        <Text fw={600} size="lg">
          Not-Aus
        </Text>
        <Text size="sm" c="dimmed" mb="md">
          Global über den roten Knopf in der Navigation, pro Quelle im Quellen-Popup, pro Person im Personen-Popup. Wirkt bei der nächsten Anfrage.
        </Text>
        {stops.history.length === 0 ? (
          <Text size="sm" c="dimmed">
            Noch nie ausgelöst.
          </Text>
        ) : (
          <Table verticalSpacing={6} fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Bereich</Table.Th>
                <Table.Th>Ausgelöst</Table.Th>
                <Table.Th>Aufgehoben</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {stops.history.map((stop) => (
                <Table.Tr key={stop.id}>
                  <Table.Td>
                    <Group gap={6} wrap="nowrap">
                      {!stop.endedAt && (
                        <Badge color="red" size="xs" variant="filled">
                          aktiv
                        </Badge>
                      )}
                      <span>
                        {SCOPE_LABELS[stop.scope]}
                        {stop.targetLabel ? `: ${stop.targetLabel}` : ""}
                      </span>
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {formatDateTime(stop.startedAt)} · {stop.startedByLabel}
                    {stop.startReason && <Text size="xs" c="dimmed">{stop.startReason}</Text>}
                    {stop.revokedConnections > 0 && (
                      <Text size="xs" c="dimmed">
                        {stop.revokedConnections} Verbindungen getrennt
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {stop.endedAt ? (
                      <>
                        {formatDateTime(stop.endedAt)} · {stop.endedByLabel}
                        {stop.endReason && <Text size="xs" c="dimmed">{stop.endReason}</Text>}
                      </>
                    ) : (
                      "–"
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </section>
    </Stack>
  );
}

// ---- Löschfrist (KONZEPT.md, Abschnitt 10, „Löschfrist im Detail“) --------------------------------------------

/** Admin schlägt vor, ein Prüfer stimmt zu. Ohne Prüfer gilt die neue Frist sofort und ist markiert. */
function RetentionSection({ me }: { me: Me }) {
  const isAdmin = me.user.role === "admin";
  const isReviewer = me.user.role === "pruefer";
  const [data, setData] = useState<{ retention: Retention; reviewers: number; minDays: number; maxDays: number } | null>(null);
  const [days, setDays] = useState<number | string>("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.get<{ retention: Retention; reviewers: number; minDays: number; maxDays: number }>("/api/retention");
      setData(result);
      setDays(result.retention.days);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <Alert color="red">{error}</Alert>;
  if (!data) return null;
  const { retention } = data;

  const act = async (run: () => Promise<unknown>, message: string) => {
    setBusy(true);
    try {
      await run();
      notifications.show({ color: "brand", message });
      setReason("");
      await load();
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const propose = (event: React.FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const result = await api.put<{ pending: boolean }>("/api/admin/retention", { days: Number(days), reason: reason.trim() || undefined });
      if (!result.pending) notifications.show({ color: "yellow", message: "Es gibt keinen Prüfer: Die neue Frist gilt sofort und ist markiert." });
    }, data.reviewers > 0 ? "Vorschlag gespeichert. Ein Prüfer muss zustimmen." : "Löschfrist geändert.");
  };

  return (
    <section>
      <Text fw={600} size="lg">
        Löschfrist
      </Text>
      <Text size="sm" c="dimmed" mb="md">
        Einträge des Protokolls werden nach {retention.days} Tagen gelöscht, und zwar monatsweise: Ein Monat geht ganz, sobald sein letzter Tag länger als
        die Frist zurückliegt. Ein Eintrag bleibt also mindestens {retention.days} Tage und höchstens etwa einen Monat länger. Mit gelöscht werden Alarme,
        erledigte Aufgaben, beendete Not-Aus-Einträge und Bereiche, die so lange aus ihrer Quelle verschwunden sind. Die Frist wird in der
        Betriebsvereinbarung festgelegt; eine Änderung schlägt ein Admin vor, ein Prüfer stimmt zu.
      </Text>
      <Stack gap="sm" maw={560}>
        <Text size="sm">
          Gilt: <b>{retention.days} Tage</b>
          {retention.updatedByLabel ? ` · geändert ${formatDateTime(retention.updatedAt)} von ${retention.updatedByLabel}` : ""}
          {retention.approvedByLabel ? `, zugestimmt von ${retention.approvedByLabel}` : ""}
          {retention.withoutReviewer && (
            <Badge ml={6} size="xs" color="yellow" variant="light">
              ohne Prüfer
            </Badge>
          )}
        </Text>
        <Text size="xs" c="dimmed">
          Ältester Eintrag: {formatDateTime(retention.oldestEntryAt)} · letzter Lauf: {formatDateTime(retention.lastRunAt)}
        </Text>
        {retention.pending && (
          <Alert color="yellow" variant="light" title={`Vorschlag: ${retention.pending.days} Tage`}>
            <Text size="sm">
              Von {retention.pending.byLabel ?? "?"} am {formatDateTime(retention.pending.at)}
              {retention.pending.reason ? `: „${retention.pending.reason}“` : ""}. Bis zur Zustimmung eines Prüfers gilt der alte Wert.
            </Text>
            <Group mt="xs" gap="xs">
              {isReviewer && (
                <Button size="xs" loading={busy} onClick={() => void act(() => api.post("/api/admin/retention/approve"), "Zugestimmt. Die neue Frist gilt.")}>
                  Zustimmen
                </Button>
              )}
              {(isReviewer || isAdmin) && (
                <Button size="xs" variant="default" loading={busy} onClick={() => void act(() => api.post("/api/admin/retention/discard"), "Vorschlag verworfen.")}>
                  {isReviewer ? "Ablehnen" : "Verwerfen"}
                </Button>
              )}
            </Group>
          </Alert>
        )}
        {isAdmin && (
          <form onSubmit={propose}>
            <Group align="flex-end" gap="sm">
              <NumberInput label="Neue Frist (Tage)" min={data.minDays} max={data.maxDays} value={days} onChange={setDays} w={160} />
              <TextInput label="Begründung (freiwillig)" value={reason} onChange={(event) => setReason(event.currentTarget.value)} maxLength={500} style={{ flex: 1 }} />
              <Button type="submit" loading={busy} disabled={Number(days) === retention.days && !retention.pending}>
                {data.reviewers > 0 ? "Vorschlagen" : "Ändern"}
              </Button>
            </Group>
            <Text size="xs" c="dimmed" mt={4}>
              {data.minDays} bis {data.maxDays} Tage.{" "}
              {data.reviewers > 0 ? "Ein Prüfer bekommt eine Mail und stimmt zu oder lehnt ab." : "Es gibt keinen Prüfer: Die Änderung gilt sofort und wird markiert."}
            </Text>
          </form>
        )}
      </Stack>
    </section>
  );
}
