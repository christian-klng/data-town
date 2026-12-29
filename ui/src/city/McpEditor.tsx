import { Button, Checkbox, Chip, Group, NumberInput, Radio, Select, Stack, TagsInput, Text, TextInput, Tooltip } from "@mantine/core";
import { IconArrowBackUp } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import {
  grantLevel,
  personGrants,
  WEEKDAY_LABELS,
  type ActionLevel,
  type AlarmOverride,
  type AlarmOverrides,
  type AreaLevel,
  type City,
  type McpScope,
  type McpTemplate,
  type WorkingHours,
} from "../api";
import { KindIcon } from "./KindIcon";
import { classificationLock } from "./lock";
import { InfoLabel, LEVEL_RANK, LevelIcon, nextLevel, RightToggle, ToggleHeads, type ToggleState } from "./parts";
import { byName, treeRows } from "./tree";

/**
 * Zugriff eines MCP (KONZEPT.md, Abschnitt 8, MCP-Ebene): Vorlage (wie), Aktionen pro Quelle bei „Benutzerdefiniert“,
 * Quellen und Bereiche (wo) und Abweichungen von den Sperrregeln (nur strenger als global). Wird beim Anlegen ohne
 * Regeln und beim Ändern mit Regeln gezeigt.
 */

export interface McpRulesInput {
  maxRecords: number | null;
  maxWritesPerHour: number | null;
  workingHours: WorkingHours | null;
  allowedNetworks: string[];
}

export interface McpEditorValue {
  name: string;
  scope: McpScope;
  rules: McpRulesInput;
  /** Abweichungen von den Alarmregeln (dürfen auch lockerer sein). */
  alarms: AlarmOverrides;
}

const LEVEL_ORDER: ActionLevel[] = ["read", "draft", "execute"];
const LEVEL_TEXT: Record<ActionLevel, string> = { read: "Lesen", draft: "Schreiben (Entwurf)", execute: "Ausführen" };

export function McpEditor({
  initial,
  city,
  personId,
  withName,
  withRules,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  initial: McpEditorValue;
  city: Pick<City, "viewer" | "templates" | "catalog" | "sources" | "grants" | "access">;
  /** Person, der der MCP gehört: Bereiche zeigen nur ihre Rechte. */
  personId: string;
  withName: boolean;
  withRules: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (value: McpEditorValue) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [template, setTemplate] = useState<McpTemplate>(initial.scope.template);
  const [actions, setActions] = useState<string[]>(initial.scope.customActions);
  const [sourceIds, setSourceIds] = useState<string[] | null>(initial.scope.sourceIds);
  const [objectLevels, setObjectLevels] = useState<Record<string, AreaLevel>>(initial.scope.objectLevels);
  const [limitAreas, setLimitAreas] = useState(Object.keys(initial.scope.objectLevels).length > 0);
  const [maxRecords, setMaxRecords] = useState<number | null>(initial.rules.maxRecords);
  const [maxWrites, setMaxWrites] = useState<number | null>(initial.rules.maxWritesPerHour);
  const [hours, setHours] = useState<WorkingHours | null>(initial.rules.workingHours);
  const [networks, setNetworks] = useState<string[]>(initial.rules.allowedNetworks);
  const [alarms, setAlarms] = useState<AlarmOverrides>(initial.alarms);

  const toggleAction = (key: string, on: boolean) => setActions((current) => (on ? [...current, key] : current.filter((entry) => entry !== key)));

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({
          name,
          scope: { template, customActions: template === "custom" ? actions : [], sourceIds, objectLevels: limitAreas ? objectLevels : {} },
          rules: { maxRecords, maxWritesPerHour: maxWrites, workingHours: hours, allowedNetworks: networks },
          alarms,
        });
      }}
    >
      <Stack gap="sm">
        {withName && <TextInput label="Name" placeholder="z.B. Claude Desktop" value={name} onChange={(event) => setName(event.currentTarget.value)} required autoFocus />}
        <Select
          label={<InfoLabel info="Welche Aktionen der MCP nutzt. Er darf nie mehr als die Person.">Vorlage</InfoLabel>}
          data={(Object.entries(city.templates) as [McpTemplate, string][]).map(([value, label]) => ({ value, label }))}
          value={template}
          onChange={(value) => value && setTemplate(value as McpTemplate)}
          allowDeselect={false}
        />
        {template === "custom" && (
          <Stack gap={6}>
            {city.catalog.map((connector) => (
              <div key={connector.sourceId}>
                <Text size="xs" fw={600} mb={4}>
                  {connector.label}
                </Text>
                {LEVEL_ORDER.map((level) => {
                  const entries = connector.actions.filter((action) => action.level === level);
                  if (entries.length === 0) return null;
                  return (
                    <Group key={level} gap={6} mb={6} align="flex-start" wrap="nowrap">
                      <span title={LEVEL_TEXT[level]} style={{ color: "var(--dt-muted)", paddingTop: 2 }}>
                        <LevelIcon level={level} size={13} />
                      </span>
                      <Group gap={6}>
                        {entries.map((action) => (
                          <Checkbox
                            key={action.key}
                            size="xs"
                            label={action.label}
                            checked={actions.includes(action.key)}
                            onChange={(event) => toggleAction(action.key, event.currentTarget.checked)}
                          />
                        ))}
                      </Group>
                    </Group>
                  );
                })}
              </div>
            ))}
          </Stack>
        )}
        <Radio.Group
          label="Quellen"
          value={sourceIds === null ? "all" : "some"}
          onChange={(value) => setSourceIds(value === "all" ? null : (sourceIds ?? city.sources.map((source) => source.id)))}
        >
          <Group gap="md" mt={4}>
            <Radio value="all" label="Alle Quellen der Person" />
            <Radio value="some" label="Nur bestimmte" />
          </Group>
        </Radio.Group>
        {sourceIds !== null && (
          <Group gap={6}>
            {city.sources.map((source) => (
              <Chip
                key={source.id}
                size="xs"
                checked={sourceIds.includes(source.id)}
                onChange={(checked) => setSourceIds(checked ? [...sourceIds, source.id] : sourceIds.filter((id) => id !== source.id))}
              >
                {source.name}
              </Chip>
            ))}
          </Group>
        )}
        <Radio.Group label="Bereiche" value={limitAreas ? "some" : "all"} onChange={(value) => setLimitAreas(value === "some")}>
          <Group gap="md" mt={4}>
            <Radio value="all" label="Alles, was die Person darf" />
            <Radio value="some" label="Eingrenzen" />
          </Group>
        </Radio.Group>
        {limitAreas && (
          <McpAreas city={city} personId={personId} sourceIds={sourceIds} value={objectLevels} onChange={setObjectLevels} />
        )}
        {withRules && (
          <>
            <Text size="sm" fw={500} mt={4}>
              <InfoLabel info="Leer lassen für die globalen Werte. Pro MCP nur strenger als global.">Sperrregeln für diesen MCP</InfoLabel>
            </Text>
            <Group grow>
              <NumberInput
                label="Höchstens Datensätze pro Abfrage"
                placeholder="global"
                min={1}
                max={1000}
                value={maxRecords ?? ""}
                onChange={(value) => setMaxRecords(typeof value === "number" ? value : null)}
              />
              <NumberInput
                label="Höchstens Schreibvorgänge pro Stunde"
                placeholder="global"
                min={0}
                max={10000}
                value={maxWrites ?? ""}
                onChange={(value) => setMaxWrites(typeof value === "number" ? value : null)}
              />
            </Group>
            <Checkbox
              label="Eigene Arbeitszeit (zusätzlich zur globalen)"
              checked={hours !== null}
              onChange={(event) => setHours(event.currentTarget.checked ? { days: [1, 2, 3, 4, 5], start: "07:00", end: "19:00" } : null)}
            />
            {hours && <HoursInput value={hours} onChange={setHours} />}
            <TagsInput
              label={
                <InfoLabel
                  info={`Feste Adressen oder Netze, z.B. 203.0.113.7 oder 203.0.113.0/24. Leer = von überall. Läuft das KI-Werkzeug in der Cloud, zählt die Adresse des Anbieters. Ihre Adresse gerade: ${city.viewer.address}`}
                >
                  Nur aus diesen Netzen erreichbar
                </InfoLabel>
              }
              placeholder={networks.length ? undefined : "von überall"}
              splitChars={[",", ";", " "]}
              maxTags={50}
              value={networks}
              // Auch eine eingefügte Liste trennen, die erst beim Verlassen des Feldes ankommt.
              onChange={(values) => setNetworks([...new Set(values.flatMap((value) => value.split(/[\s,;]+/)).filter(Boolean))])}
            />
            <Text size="sm" fw={500} mt={4}>
              <InfoLabel info="Abweichungen von den Alarmregeln, z.B. für einen MCP, der regelmäßig viel exportiert. Dürfen auch lockerer sein.">
                Alarme für diesen MCP
              </InfoLabel>
            </Text>
            <AlarmOverrideInput
              label="Ungewöhnlich viele Abfragen"
              value={alarms.unusual_queries}
              withMinimum
              onChange={(value) => setAlarms(withOverride(alarms, "unusual_queries", value))}
            />
            <AlarmOverrideInput
              label="Viele Abfragen auf 🟡 Daten"
              value={alarms.personal_queries}
              onChange={(value) => setAlarms(withOverride(alarms, "personal_queries", value))}
            />
          </>
        )}
        <Group gap="xs">
          <Button type="submit" loading={busy} disabled={withName && !name.trim()}>
            {submitLabel}
          </Button>
          <Button variant="default" onClick={onCancel}>
            Abbrechen
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** Nächster Eintrag im Baum (eigener oder vom Bereich darüber), sonst keine Grenze. */
function mcpLevelOf(id: string, parents: Map<string, string | null>, levels: Record<string, AreaLevel>): { level: AreaLevel | "all"; own: boolean } {
  let current: string | null | undefined = id;
  for (let depth = 0; current && depth < 60; depth += 1) {
    const value = levels[current];
    if (value !== undefined) return { level: value, own: depth === 0 };
    current = parents.get(current);
  }
  return { level: "all", own: false };
}

const rankOf = (level: AreaLevel | "all" | null): number => (level === "all" ? 4 : !level || level === "none" ? 0 : LEVEL_RANK[level]);

/**
 * Bereiche eines MCP: dieselben Schalter 👁 ✏️ ⚡ wie bei der Person, aber nur bis zu ihren Rechten. Ein Eintrag gilt
 * für den Bereich und alles darunter, der Pfeil setzt einen Unterbereich zurück auf den Bereich darüber.
 */
function McpAreas({
  city,
  personId,
  sourceIds,
  value,
  onChange,
}: {
  city: Pick<City, "sources" | "grants" | "access">;
  personId: string;
  sourceIds: string[] | null;
  value: Record<string, AreaLevel>;
  onChange: (value: Record<string, AreaLevel>) => void;
}) {
  const personLevels = useMemo(
    () => new Map([...personGrants(city, personId).values()].filter((grant) => grant.read).map((grant) => [grant.objectId, grantLevel(grant)])),
    [city, personId],
  );
  const parents = useMemo(() => new Map(city.sources.flatMap((source) => source.objects.map((object) => [object.id, object.parentId] as const))), [city.sources]);
  const sources = city.sources
    .filter((source) => sourceIds === null || sourceIds.includes(source.id))
    .map((source) => ({
      source,
      rows: treeRows(
        source.objects.filter((object) => personLevels.has(object.id) && !object.missing),
        byName,
      ),
    }))
    .filter((entry) => entry.rows.length > 0);

  if (sources.length === 0) {
    return (
      <Text size="xs" c="dimmed">
        Die Person hat in diesen Quellen noch keine Rechte.
      </Text>
    );
  }
  return (
    <Stack gap={10}>
      {sources.map(({ source, rows }) => (
        <div key={source.id}>
          <div className="dt-table-head">
            <span>{source.name}</span>
            <ToggleHeads />
          </div>
          {rows.map(({ object, depth, label }) => {
            const person = personLevels.get(object.id) ?? null;
            const mcp = mcpLevelOf(object.id, parents, value);
            const shown = Math.min(rankOf(person), rankOf(mcp.level));
            const current: ActionLevel | null = shown === 0 ? null : (["read", "draft", "execute"] as const)[shown - 1]!;
            const lock = classificationLock(object);
            const state = (target: ActionLevel): ToggleState =>
              lock ? "na" : shown >= LEVEL_RANK[target] ? "on" : rankOf(person) >= LEVEL_RANK[target] ? "off" : "na";
            return (
              <div key={object.id} className={`dt-area-row${depth > 0 ? " child" : ""}`} style={depth > 0 ? ({ "--depth": depth } as React.CSSProperties) : undefined}>
                <span className="dt-area-name">
                  <KindIcon object={object} />
                  <span className="text" title={object.name}>
                    {label}
                  </span>
                </span>
                <span className="dt-toggles" style={{ gap: 4 }}>
                  {mcp.own && object.parentId ? (
                    <Tooltip label="Zurück auf den Bereich darüber" withArrow>
                      <button
                        type="button"
                        className="dt-reset"
                        aria-label={`${object.name}: wie der Bereich darüber`}
                        onClick={() => {
                          const next = { ...value };
                          delete next[object.id];
                          onChange(next);
                        }}
                      >
                        <IconArrowBackUp size={14} />
                      </button>
                    </Tooltip>
                  ) : (
                    <span style={{ width: 20 }} />
                  )}
                  {(["read", "draft", "execute"] as const).map((target) => (
                    <RightToggle
                      key={target}
                      level={target}
                      objectName={object.name}
                      state={state(target)}
                      inherited={!mcp.own && mcp.level !== "all"}
                      reason={lock ?? "Die Person hat dieses Recht nicht"}
                      disabled={false}
                      onToggle={() => onChange({ ...value, [object.id]: nextLevel(current, target) ?? "none" })}
                    />
                  ))}
                </span>
              </div>
            );
          })}
        </div>
      ))}
    </Stack>
  );
}

/** Wochentage und Uhrzeit. */
export function HoursInput({ value, onChange, disabled }: { value: WorkingHours; onChange: (value: WorkingHours) => void; disabled?: boolean }) {
  return (
    <Stack gap={6}>
      <Chip.Group
        multiple
        value={value.days.map(String)}
        onChange={(days) => onChange({ ...value, days: days.map(Number).sort((a, b) => a - b) })}
      >
        <Group gap={4}>
          {WEEKDAY_LABELS.map((label, index) => (
            <Chip key={label} value={String(index + 1)} size="xs" disabled={disabled}>
              {label}
            </Chip>
          ))}
        </Group>
      </Chip.Group>
      <Group gap="xs" align="center">
        <TextInput type="time" aria-label="Beginn" value={value.start} onChange={(event) => onChange({ ...value, start: event.currentTarget.value })} disabled={disabled} w={110} />
        <span>bis</span>
        <TextInput type="time" aria-label="Ende" value={value.end} onChange={(event) => onChange({ ...value, end: event.currentTarget.value })} disabled={disabled} w={110} />
        <span style={{ color: "var(--dt-muted)" }}>Uhr</span>
      </Group>
    </Stack>
  );
}

function withOverride(current: AlarmOverrides, rule: keyof AlarmOverrides, value: AlarmOverride | undefined): AlarmOverrides {
  const next = { ...current };
  if (value) next[rule] = value;
  else delete next[rule];
  return next;
}

/** Eine Alarmregel pro MCP: wie global, aus oder eigene Schwelle. */
function AlarmOverrideInput({
  label,
  value,
  withMinimum,
  onChange,
}: {
  label: string;
  value: AlarmOverride | undefined;
  withMinimum?: boolean;
  onChange: (value: AlarmOverride | undefined) => void;
}) {
  const mode = !value ? "global" : value.enabled ? "own" : "off";
  return (
    <Group gap="sm" align="flex-end" wrap="nowrap">
      <Select
        label={label}
        w={230}
        data={[
          { value: "global", label: "wie global" },
          { value: "off", label: "aus" },
          { value: "own", label: "eigene Schwelle" },
        ]}
        value={mode}
        allowDeselect={false}
        onChange={(next) =>
          onChange(next === "off" ? { enabled: false } : next === "own" ? { enabled: true, threshold: withMinimum ? 5 : 100, ...(withMinimum ? { minimum: 100 } : {}) } : undefined)
        }
      />
      {value?.enabled && (
        <>
          <NumberInput
            label={withMinimum ? "mehr als × Durchschnitt" : "mehr als pro Stunde"}
            min={1}
            max={100000}
            w={160}
            value={value.threshold}
            onChange={(next) => typeof next === "number" && onChange({ ...value, threshold: next })}
          />
          {withMinimum && (
            <NumberInput
              label="mindestens pro Stunde"
              min={1}
              max={100000}
              w={160}
              value={value.minimum ?? ""}
              onChange={(next) => onChange({ ...value, minimum: typeof next === "number" ? next : null })}
            />
          )}
        </>
      )}
    </Group>
  );
}
