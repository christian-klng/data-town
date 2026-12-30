import { ActionIcon, Alert, Badge, Button, CopyButton, Group, Menu, Modal, Select, Stack, Text, Textarea, Tooltip } from "@mantine/core";
import { IconCheck, IconChevronRight, IconCopy, IconDots, IconEye, IconListDetails, IconPlayerStop, IconPlus, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { ACCESS_MODE_LABELS, ACCESS_MODES, type AccessMode } from "../../../src/shared/access";
import { accessModeOf, formatDateTime, formatRelative, grantLevel, type ActionLevel, type City, type CitySource, type Grant, type Mcp, type Resident, type Role } from "../api";
import { EndStopModal, StartStopModal } from "../components/StopDialogs";
import { sourceIcon, type Access } from "./CityMap";
import { EffectiveRightsModal } from "./EffectiveRightsModal";
import { McpEditor, type McpEditorValue } from "./McpEditor";
import { AccessBar, effectiveState, InfoLabel, type ToggleState } from "./parts";
import { describeHours } from "./rules";
import { navigate } from "../router";

export interface PersonPopupProps {
  person: Resident;
  sources: CitySource[];
  grants: Map<string, Grant>;
  access: Map<string, Access>;
  selectedSourceId: string | null;
  viewer: { id: string; role: Role };
  city: Pick<City, "viewer" | "templates" | "catalog" | "sources" | "grants" | "access">;
  tab: "sources" | "mcps";
  busy: boolean;
  /** Ein Quellen-Popup ist rechts offen: Platz lassen. */
  beside: boolean;
  onTab: (tab: "sources" | "mcps") => void;
  onClose: () => void;
  onPickSource: (id: string) => void;
  onSetMode: (sourceId: string, mode: AccessMode) => void;
  onCreateMcp: (value: McpEditorValue) => Promise<boolean>;
  onUpdateMcp: (mcp: Mcp, value: McpEditorValue) => Promise<boolean>;
  onApprove: (mcp: Mcp) => void;
  onDiscardChange: (mcp: Mcp) => void;
  onSetStatus: (mcp: Mcp, status: "active" | "disabled", reason?: string) => void;
  onDeleteMcp: (mcp: Mcp) => void;
  onRevoke: (connectionId: string, own: boolean) => void;
  onStop: (reason: string, revokeConnections: boolean) => Promise<boolean>;
  onEndStop: (stopId: string, reason: string) => Promise<boolean>;
}

const STATUS = {
  active: { label: "aktiv", color: "green" },
  pending: { label: "wartet auf Freigabe", color: "orange" },
  disabled: { label: "gesperrt", color: "gray" },
} as const;

export function PersonPopup(props: PersonPopupProps) {
  const { person, sources, grants, access, viewer, tab } = props;
  const pending = person.mcps.filter((mcp) => mcp.status === "pending" || mcp.pendingChange).length;
  const isAdmin = viewer.role === "admin";
  const [stopping, setStopping] = useState(false);
  const [ending, setEnding] = useState(false);

  return (
    <section className={`dt-popup person${props.beside ? " beside" : ""}`} aria-label={`Zugriff von ${person.name}`}>
      <div className="dt-person-head">
        <span className="dt-avatar on" aria-hidden="true">
          {person.initials}
        </span>
        <span style={{ fontSize: 15, fontWeight: 600 }}>{person.name}</span>
        <span style={{ color: "var(--dt-muted)" }}>
          {person.roleLabel}
          {!person.active && " · deaktiviert"}
        </span>
        {person.stop && (
          <Badge color="red" variant="filled" size="sm">
            gestoppt
          </Badge>
        )}
        <div className="dt-tabs" role="tablist" aria-label="Ansicht">
          <button type="button" role="tab" aria-selected={tab === "sources"} onClick={() => props.onTab("sources")}>
            Quellen
          </button>
          <button type="button" role="tab" aria-selected={tab === "mcps"} onClick={() => props.onTab("mcps")}>
            MCPs {person.mcps.length > 0 && <span style={{ color: "var(--dt-muted)", fontWeight: 400 }}>{person.mcps.length}</span>}
            {pending > 0 && <span className="dt-pending-dot" style={{ display: "inline-block", marginLeft: 6, verticalAlign: 1 }} />}
          </button>
        </div>
        {isAdmin && !person.stop && (
          <Menu position="bottom-end" shadow="xl">
            <Menu.Target>
              <button type="button" className="dt-close" aria-label={`Weitere Aktionen für ${person.name}`}>
                <IconDots size={15} />
              </button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item color="red" leftSection={<IconPlayerStop size={14} />} onClick={() => setStopping(true)}>
                Alle MCPs stoppen
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
        {viewer.role !== "mitarbeiter" && (
          <button type="button" className="dt-close" aria-label="Schließen" onClick={props.onClose} style={isAdmin && !person.stop ? { marginLeft: 0 } : undefined}>
            <IconX size={15} />
          </button>
        )}
      </div>
      {person.stop && (
        <Alert color="red" variant="light" radius={0} p="sm" title="Not-Aus: alle MCPs gestoppt">
          <Text size="sm">
            Seit {formatRelative(person.stop.startedAt)} ({person.stop.startedByLabel}){person.stop.reason ? `: ${person.stop.reason}` : ""}. Das Konto bleibt aktiv,
            jeder Aufruf einer KI wird abgelehnt.
          </Text>
          {isAdmin && (
            <Button size="xs" mt="xs" variant="white" color="red" onClick={() => setEnding(true)}>
              Aufheben
            </Button>
          )}
        </Alert>
      )}
      <div className="dt-person-body">{tab === "sources" ? sourcesTab() : <McpsTab {...props} />}</div>

      <StartStopModal
        opened={stopping}
        title={`Alle MCPs von ${person.name} stoppen?`}
        description="Jeder Aufruf einer KI für diese Person wird abgelehnt, laufende Aufrufe dürfen enden. Das Konto bleibt aktiv."
        allowRevoke
        busy={props.busy}
        onClose={() => setStopping(false)}
        onConfirm={async (reason, revoke) => (await props.onStop(reason, revoke)) && setStopping(false)}
      />
      {person.stop && (
        <EndStopModal
          opened={ending}
          title={`Not-Aus für ${person.name} aufheben`}
          busy={props.busy}
          onClose={() => setEnding(false)}
          onConfirm={async (reason) => (await props.onEndStop(person.stop!.id, reason)) && setEnding(false)}
        />
      )}
    </section>
  );

  function sourcesTab() {
    if (sources.length === 0) {
      return (
        <Text size="sm" c="dimmed" p="lg">
          {viewer.role === "mitarbeiter" ? "Sie haben noch keine Rechte auf Daten. Ein Admin kann sie vergeben." : "Noch keine Quellen angebunden."}
        </Text>
      );
    }
    return (
      <>
        <div className="dt-grid-row head">
          <span>Quelle</span>
          <InfoLabel info="„Wie global“: Es gelten die Rechte der Quelle. „Angepasst“: eigene Rechte pro Bereich. „Kein Zugriff“: Die Quelle ist für diese Person gesperrt.">Zugriff</InfoLabel>
          <span>Lesen</span>
          <span>Schreiben</span>
          <span>Ausführen</span>
          <span />
        </div>
        {sources.map((source) => {
          // Übersicht: „an“ nur, wo das Recht auch wirkt.
          const present = source.objects.filter((o) => !o.missing);
          const column = (level: ActionLevel): ToggleState[] => present.map((o) => effectiveState(o, grantLevel(grants.get(o.id)), level));
          const mode = accessModeOf(props.city, person.id, source.id);
          const none = access.get(source.id) === "none";
          return (
            <div
              key={source.id}
              className={`dt-grid-row source${none ? " off" : ""}${source.id === props.selectedSourceId ? " selected" : ""}`}
              onClick={() => props.onPickSource(source.id)}
            >
              <button
                type="button"
                className="dt-row-button"
                title={source.connection}
                aria-pressed={source.id === props.selectedSourceId}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onPickSource(source.id);
                }}
              >
                <span className="dt-row-name">
                <span className="dt-icon-tile small" aria-hidden="true">
                  {sourceIcon(source.kind, 13)}
                </span>
                <span className="dt-ellipsis">{source.name}</span>
                {source.stop && (
                  <Badge color="red" variant="light" size="xs">
                    gestoppt
                  </Badge>
                )}
              </span>
              </button>
              {isAdmin ? (
                <span onClick={(event) => event.stopPropagation()}>
                  <Select
                    size="xs"
                    aria-label={`Zugriff von ${person.name} auf ${source.name}`}
                    data={ACCESS_MODES.map((value) => ({ value, label: ACCESS_MODE_LABELS[value] }))}
                    value={mode}
                    allowDeselect={false}
                    disabled={props.busy}
                    onChange={(value) => value && value !== mode && props.onSetMode(source.id, value as AccessMode)}
                  />
                </span>
              ) : (
                <span>{ACCESS_MODE_LABELS[mode]}</span>
              )}
              <AccessBar states={column("read")} />
              <AccessBar states={column("draft")} />
              <AccessBar states={column("execute")} />
              <IconChevronRight size={14} color="var(--dt-faint)" />
            </div>
          );
        })}
      </>
    );
  }
}

function rulesSummary(mcp: Mcp): string | null {
  const parts: string[] = [];
  if (mcp.maxRecords !== null) parts.push(`höchstens ${mcp.maxRecords} Datensätze`);
  if (mcp.maxWritesPerHour !== null) parts.push(`höchstens ${mcp.maxWritesPerHour} Schreibvorgänge pro Stunde`);
  if (mcp.workingHours) parts.push(describeHours(mcp.workingHours));
  if (mcp.allowedNetworks.length) parts.push(`nur aus ${mcp.allowedNetworks.join(", ")}`);
  return parts.length ? parts.join(", ") : null;
}

function McpsTab(props: PersonPopupProps) {
  const { person, viewer, city } = props;
  const isAdmin = viewer.role === "admin";
  const own = person.id === viewer.id;
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [reenabling, setReenabling] = useState<Mcp | null>(null);
  const [reason, setReason] = useState("");
  const sourceName = (id: string) => city.sources.find((source) => source.id === id)?.name ?? "unbekannte Quelle";

  return (
    <div>
      {person.mcps.length === 0 && !creating && (
        <Text size="sm" c="dimmed" px={20} py="md">
          <InfoLabel info="Ein MCP ist der Zugang, über den ein KI-Werkzeug wie Claude oder ChatGPT die freigegebenen Daten nutzen darf.">
            {own ? "Für Sie ist noch kein MCP eingerichtet." : "Noch kein MCP eingerichtet."}
          </InfoLabel>
        </Text>
      )}
      {person.mcps.map((mcp) => {
        const rules = rulesSummary(mcp);
        if (editing === mcp.id) {
          return (
            <div key={mcp.id} className="dt-mcp">
              <Text fw={600}>{mcp.name}: Zugriff ändern</Text>
              <McpEditor
                initial={{
                  name: mcp.name,
                  scope: { template: mcp.template, customActions: mcp.customActions, sourceIds: mcp.sourceIds, objectLevels: mcp.objectLevels },
                  rules: { maxRecords: mcp.maxRecords, maxWritesPerHour: mcp.maxWritesPerHour, workingHours: mcp.workingHours, allowedNetworks: mcp.allowedNetworks },
                  alarms: mcp.alarmOverrides,
                }}
                city={city}
                personId={person.id}
                withName={false}
                withRules
                submitLabel="Speichern"
                busy={props.busy}
                onCancel={() => setEditing(null)}
                onSubmit={async (value) => (await props.onUpdateMcp(mcp, value)) && setEditing(null)}
              />
            </div>
          );
        }
        return (
          <div key={mcp.id} className="dt-mcp">
            <Group gap="sm" wrap="nowrap">
              <span style={{ fontWeight: 600 }}>{mcp.name}</span>
              <Badge variant="light" color="gray" size="sm">
                {mcp.templateLabel}
              </Badge>
              {mcp.autoDisabled ? (
                <Tooltip label={`Automatisch gesperrt am ${formatDateTime(mcp.autoDisabled.at)}. Wieder einschalten mit Begründung.`} withArrow>
                  <Badge variant="light" color="red" size="sm">
                    gesperrt (Regel „{mcp.autoDisabled.ruleLabel}“)
                  </Badge>
                </Tooltip>
              ) : (
                <Badge variant="light" color={STATUS[mcp.status].color} size="sm">
                  {STATUS[mcp.status].label}
                </Badge>
              )}
              {mcp.status === "active" && mcp.approvedWithoutSecondPerson && (
                <Tooltip label="Es gab keine zweite Person, die hätte freigeben können." withArrow>
                  <Badge variant="outline" color="orange" size="sm">
                    ohne zweite Person
                  </Badge>
                </Tooltip>
              )}
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <Button size="compact-sm" variant="subtle" leftSection={<IconEye size={14} />} onClick={() => setViewing(mcp.id)}>
                  Rechte ansehen
                </Button>
                {own && (
                  <Button size="compact-sm" variant="subtle" leftSection={<IconListDetails size={14} />} onClick={() => navigate(`/mein-protokoll?mcp=${mcp.id}`)}>
                    Protokoll
                  </Button>
                )}
                {(mcp.status === "pending" || mcp.pendingChange) &&
                  (viewer.role === "admin" || viewer.role === "pruefer") &&
                  !own &&
                  mcp.pendingChangeBy !== viewer.id &&
                  !(mcp.status === "pending" && (mcp.requestedBy ?? mcp.createdBy) === viewer.id) && (
                    <Button size="compact-sm" onClick={() => props.onApprove(mcp)} loading={props.busy}>
                      Freigeben
                    </Button>
                  )}
                {isAdmin && (
                  <Menu position="bottom-end" shadow="xl">
                    <Menu.Target>
                      <ActionIcon variant="subtle" color="gray" aria-label={`Aktionen für ${mcp.name}`}>
                        <IconDots size={15} />
                      </ActionIcon>
                    </Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item onClick={() => setEditing(mcp.id)}>Zugriff ändern</Menu.Item>
                      {mcp.status === "disabled" ? (
                        <Menu.Item onClick={() => (mcp.autoDisabled ? setReenabling(mcp) : props.onSetStatus(mcp, "active"))}>Wieder aktivieren</Menu.Item>
                      ) : (
                        <Menu.Item onClick={() => props.onSetStatus(mcp, "disabled")}>Sperren (trennt alle Verbindungen)</Menu.Item>
                      )}
                      <Menu.Item color="red" onClick={() => props.onDeleteMcp(mcp)}>
                        Löschen
                      </Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                )}
              </span>
            </Group>
            {mcp.pendingChange && (
              <Alert variant="light" color="orange" p="xs">
                <Text size="sm">
                  {mcp.pendingChangeByLabel ?? "Ein Admin"} möchte die Vorlage auf „{mcp.pendingTemplateLabel}“ erweitern
                  {mcp.pendingChange.sourceIds ? ` (Quellen: ${mcp.pendingChange.sourceIds.map(sourceName).join(", ")})` : ""}. Eine zweite Person gibt das frei,
                  bis dahin gilt „{mcp.templateLabel}“.
                </Text>
                {isAdmin && (
                  <Button size="compact-xs" variant="default" mt={6} onClick={() => props.onDiscardChange(mcp)} loading={props.busy}>
                    Verwerfen
                  </Button>
                )}
              </Alert>
            )}
            {mcp.status === "active" && (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ color: "var(--dt-muted)", width: 96, flexShrink: 0 }}>Adresse</span>
                <div className="dt-url" style={{ flex: 1 }}>
                  <span>{mcp.url}</span>
                  <CopyButton value={mcp.url}>
                    {({ copied, copy }) => (
                      <Button size="compact-xs" variant={copied ? "light" : "subtle"} onClick={copy} leftSection={copied ? <IconCheck size={12} /> : <IconCopy size={12} />}>
                        {copied ? "Kopiert" : "Kopieren"}
                      </Button>
                    )}
                  </CopyButton>
                </div>
              </div>
            )}
            {mcp.status === "pending" && (
              <Text size="sm" c="dimmed">
                {own
                  ? "Eine zweite Person (ein anderer Admin) muss diesen MCP freigeben, bevor er sich verbinden lässt."
                  : "Wartet auf die Freigabe durch eine zweite Person."}
              </Text>
            )}
            {(mcp.sourceIds || rules) && (
              <div style={{ display: "flex", gap: 8 }}>
                <span style={{ color: "var(--dt-muted)", width: 96, flexShrink: 0 }}>Grenzen</span>
                <span style={{ color: "var(--dt-text-2)" }}>
                  {[mcp.sourceIds ? `nur ${mcp.sourceIds.map(sourceName).join(", ")}` : null, rules].filter(Boolean).join(" · ")}
                </span>
              </div>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <span style={{ color: "var(--dt-muted)", width: 96, flexShrink: 0 }}>Verbindungen</span>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1 }}>
                {mcp.connectionList.length === 0 && <span style={{ color: "var(--dt-muted)" }}>keine</span>}
                {mcp.connectionList.map((connection) => (
                  <div key={connection.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontWeight: 500 }}>{connection.clientName ?? "Unbekanntes Werkzeug"}</span>
                    <span style={{ color: "var(--dt-muted)" }}>zuletzt {formatRelative(connection.lastUsedAt ?? connection.createdAt)}</span>
                    {(isAdmin || own) && (
                      <Button size="compact-xs" variant="subtle" color="red" ml="auto" onClick={() => props.onRevoke(connection.id, own)}>
                        Trennen
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      })}
      {isAdmin &&
        (creating ? (
          <div className="dt-mcp">
            <Text fw={600}>Neuer MCP</Text>
            <McpEditor
              initial={{ name: "", scope: { template: "read_only", customActions: [], sourceIds: null, objectLevels: {} }, rules: { maxRecords: null, maxWritesPerHour: null, workingHours: null, allowedNetworks: [] }, alarms: {} }}
              city={city}
              personId={person.id}
              withName
              withRules={false}
              submitLabel="Anlegen"
              busy={props.busy}
              onCancel={() => setCreating(false)}
              onSubmit={async (value) => (await props.onCreateMcp(value)) && setCreating(false)}
            />
          </div>
        ) : (
          <div style={{ padding: "10px 14px" }}>
            <Button variant="subtle" size="compact-sm" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)} disabled={!person.active}>
              MCP anlegen
            </Button>
          </div>
        ))}
      <EffectiveRightsModal mcpId={viewing} onClose={() => setViewing(null)} />
      <Modal
        opened={reenabling !== null}
        onClose={() => {
          setReenabling(null);
          setReason("");
        }}
        title="MCP wieder einschalten"
      >
        {reenabling && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              props.onSetStatus(reenabling, "active", reason.trim());
              setReenabling(null);
              setReason("");
            }}
          >
            <Stack>
              <Text size="sm">
                Die Regel „{reenabling.autoDisabled?.ruleLabel}“ hat „{reenabling.name}“ am {formatDateTime(reenabling.autoDisabled?.at ?? null)} gesperrt. Warum darf er wieder?
              </Text>
              <Textarea label="Begründung" required autosize minRows={2} value={reason} onChange={(event) => setReason(event.currentTarget.value)} data-autofocus />
              <Group justify="flex-end">
                <Button type="submit" disabled={!reason.trim()}>
                  Wieder einschalten
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>
    </div>
  );
}
