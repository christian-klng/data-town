import { Alert, Badge, Button, Checkbox, Group, HoverCard, Menu, PasswordInput, Popover, Select, Text, TextInput, Tooltip } from "@mantine/core";
import {
  IconArrowBackUp,
  IconCheck,
  IconDots,
  IconExternalLink,
  IconInfoCircle,
  IconPlayerStop,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconX,
} from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ACCESS_MODE_LABELS, type AccessMode } from "../../../src/shared/access";
import {
  ACCESS_LABELS,
  api,
  ApiError,
  formatRelative,
  grantLevel,
  type ActionLevel,
  type AreaLevel,
  type CityObject,
  type CitySource,
  type Grant,
  type Resident,
  type Role,
  type SourceAccount,
} from "../api";
import { EndStopModal, StartStopModal } from "../components/StopDialogs";
import { HEALTH_COLORS, sourceIcon } from "./CityMap";
import { InfoLabel, LEVEL_RANK, LevelIcon, nextLevel, reasonFor, RightToggle, ToggleHeads, toggleStates, type ToggleState } from "./parts";
import { classificationLock, nothingClassified, sourceLock } from "./lock";
import { SourceClassify } from "./SourceClassify";
import { canRename, RenameFolder } from "./RenameFolder";
import { KindIcon } from "./KindIcon";
import { byName, isTree, treeRows, type TreeRow } from "./tree";

/** Quellen mit Anmeldung per OAuth (KONZEPT.md, Abschnitt 5): „Neu verbinden“ statt Passwort. */
const OAUTH_KINDS = new Set(["notion", "miro", "teams"]);

async function reconnect(sourceId: string): Promise<string | null> {
  try {
    const { url } = await api.post<{ url: string }>(`/api/admin/sources/${sourceId}/reconnect`, {});
    window.location.href = url;
    return null;
  } catch (error) {
    return error instanceof ApiError ? error.message : String(error);
  }
}

const HEALTH_LABELS = { green: "in Ordnung", yellow: "Hinweis", red: "Achtung", unknown: "noch nicht geprüft" } as const;

export interface SourcePopupProps {
  source: CitySource;
  person: Resident | null;
  /** Zugriff der gewählten Person auf diese Quelle. */
  mode: AccessMode | null;
  grants: Map<string, Grant>;
  canEdit: boolean;
  /** Prüfer und Admins sehen den Zustand. */
  full: boolean;
  installHint: boolean;
  busy: boolean;
  viewer: { id: string; role: Role };
  /** Für die Kontozuordnung (Mail). */
  residents: Resident[];
  onClose: () => void;
  onSetGrant: (objectId: string, level: ActionLevel | null | "inherit") => void;
  /** Grenze des Bereichs (Admin-Ebene), ohne gewählte Person. */
  onSetArea: (objectId: string, level: AreaLevel | "inherit", disabledActions?: string[]) => void;
  onSetAccess: (level: ActionLevel) => void;
  onApproveAccess: () => void;
  onDiscardAccess: () => void;
  onStop: (reason: string) => Promise<boolean>;
  onEndStop: (stopId: string, reason: string) => Promise<boolean>;
  onAccount: (method: "put" | "post" | "delete", path: string, body: unknown, success: string) => Promise<boolean>;
  onSync: () => void;
  onRename: (name: string) => void;
  onResponsible: (userId: string | null) => void;
  onDelete: () => void;
}

export function SourcePopup(props: SourcePopupProps) {
  const { source, person, mode, grants, canEdit, full } = props;
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [ending, setEnding] = useState(false);
  /** Ohne gewählte Person sehen Admins und Prüfer die Grenzen der Bereiche. */
  const areaMode = !person && full;
  /** Noch nichts eingestuft: Rechte gibt es erst danach, also zuerst die Einstufung anbieten. */
  const classifyFirst = full && nothingClassified(source.objects);

  const areaHelp = areaMode
    ? "Die Schalter in dieser Zeile gelten für die ganze Quelle, die darunter für einzelne Bereiche. Unterordner übernehmen sie vom Ordner darüber. Einzelne Aktionen stehen am Namen des Bereichs."
    : mode === "global"
      ? `Es gelten die Rechte der Quelle.${canEdit ? " Zum Ändern die Person abwählen oder in ihrer Quellen-Liste „Angepasst“ wählen." : ""}`
      : mode === "none"
        ? "Diese Person hat keinen Zugriff auf die Quelle."
        : "Eigene Rechte dieser Person, höchstens so viel, wie die Quelle erlaubt.";

  /** Wessen Postfach das ist, wenn es einer Person zugeordnet ist. */
  const ownerName = (object: CityObject) => props.residents.find((resident) => resident.id === object.ownerUserId)?.name;

  const rows = useMemo((): TreeRow[] => {
    const needle = query.trim().toLowerCase();
    // Bäume (Postfach → Ordner) stehen in ihrer Ordnung, flache Listen nach Namen, Verschwundenes zuletzt.
    if (!needle && isTree(source.objects)) {
      return treeRows(source.objects, (a, b) => Number(a.missing) - Number(b.missing) || byName(a, b));
    }
    return [...source.objects]
      .filter((object) => object.name.toLowerCase().includes(needle))
      .sort((a, b) => Number(a.missing) - Number(b.missing) || byName(a, b))
      .map((object) => ({ object, depth: 0, label: object.name }));
  }, [source.objects, query]);

  const checks = source.healthChecks ?? [];
  const oauth = OAUTH_KINDS.has(source.kind);
  const accessBroken = checks.some((check) => check.id === "access" && check.status === "red");
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const startReconnect = () => void reconnect(source.id).then(setReconnectError);
  const notInstalled = checks.some((check) => check.id === "installed" && check.status !== "green");

  return (
    <section className="dt-popup source" aria-label={`Quelle ${source.name}`}>
      <div className="dt-popup-head">
        <span className="dt-icon-tile" aria-hidden="true">
          {sourceIcon(source.kind, 16, 1.8)}
        </span>
        {renaming !== null ? (
          <form
            style={{ display: "flex", gap: 6, flex: 1 }}
            onSubmit={(event) => {
              event.preventDefault();
              props.onRename(renaming);
              setRenaming(null);
            }}
          >
            <TextInput size="xs" value={renaming} onChange={(event) => setRenaming(event.currentTarget.value)} autoFocus style={{ flex: 1 }} aria-label="Name der Quelle" />
            <Button size="xs" type="submit" px={8} aria-label="Speichern">
              <IconCheck size={14} />
            </Button>
          </form>
        ) : (
          <h2 className="dt-popup-title">{source.name}</h2>
        )}
        {source.stop && renaming === null && (
          <Badge color="red" variant="filled" size="sm">
            gestoppt
          </Badge>
        )}
        {canEdit && renaming === null && (
          <Menu position="bottom-end" shadow="xl">
            <Menu.Target>
              <button type="button" className="dt-close" aria-label="Weitere Aktionen" style={{ marginLeft: "auto" }}>
                <IconDots size={15} />
              </button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item onClick={() => setRenaming(source.name)}>Umbenennen</Menu.Item>
              {oauth && <Menu.Item onClick={startReconnect}>Neu verbinden</Menu.Item>}
              {!source.stop && (
                <Menu.Item color="red" leftSection={<IconPlayerStop size={14} />} onClick={() => setStopping(true)}>
                  Quelle stoppen
                </Menu.Item>
              )}
              <Menu.Item color="red" onClick={() => setConfirmDelete(true)}>
                Quelle entfernen
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
        <button type="button" className="dt-close" aria-label="Schließen" onClick={props.onClose} style={canEdit ? { marginLeft: 0 } : undefined}>
          <IconX size={15} />
        </button>
      </div>

      {confirmDelete && (
        <Alert color="red" variant="light" title="Quelle entfernen?" p="sm">
          <Text size="sm" mb="xs">
            Alle Objekte, Einstufungen und Rechte dieser Quelle werden gelöscht.{" "}
            {source.kind === "github"
              ? "Die App bei GitHub bleibt bestehen und lässt sich dort deinstallieren."
              : source.kind === "imap"
                ? "Am Mailserver ändert sich nichts. Hinterlegte Passwörter werden gelöscht."
                : source.kind === "exchange"
                  ? "In Exchange ändert sich nichts. Das hinterlegte Passwort des Dienstkontos wird gelöscht."
                  : source.kind === "database"
                    ? "In der Datenbank ändert sich nichts. Das hinterlegte Passwort wird gelöscht."
                    : oauth
                    ? "Beim Anbieter ändert sich nichts. Die Anmeldung lässt sich dort widerrufen."
                    : "In der Nextcloud ändert sich nichts."}
          </Text>
          <Group gap="xs">
            <Button size="xs" color="red" onClick={props.onDelete} loading={props.busy}>
              Entfernen
            </Button>
            <Button size="xs" variant="default" onClick={() => setConfirmDelete(false)}>
              Abbrechen
            </Button>
          </Group>
        </Alert>
      )}

      {source.stop && (
        <Alert color="red" variant="light" p="sm" title="Not-Aus: Quelle gestoppt">
          <Text size="sm">
            Seit {formatRelative(source.stop.startedAt)} ({source.stop.startedByLabel}){source.stop.reason ? `: ${source.stop.reason}` : ""}. Keine KI erreicht
            diese Quelle, Synchronisierung und Prüfung pausieren.
          </Text>
          {canEdit && (
            <Button size="xs" mt="xs" variant="white" color="red" onClick={() => setEnding(true)}>
              Aufheben
            </Button>
          )}
        </Alert>
      )}

      <div className="dt-props">
        <span className="label">Zugang</span>
        <span className="dt-ellipsis">{source.connection}</span>
        <span className="label">Ansicht</span>
        <span>{person && mode ? `${person.name} · ${ACCESS_MODE_LABELS[mode]}` : "Global"}</span>
        {full && (
          <>
            <span className="label">
              <InfoLabel info="Wer für diese Quelle zuständig ist, z.B. für Einstufung und Zugriffe. Rechte entstehen dadurch nicht.">Zuständig</InfoLabel>
            </span>
            {canEdit ? (
              <Select
                size="xs"
                aria-label="Zuständige Person"
                placeholder="niemand"
                clearable
                searchable
                disabled={props.busy}
                value={source.responsible?.userId ?? null}
                data={[
                  ...props.residents.filter((resident) => resident.active).map((resident) => ({ value: resident.id, label: resident.name })),
                  ...(source.responsible && !source.responsible.active
                    ? [{ value: source.responsible.userId, label: `${source.responsible.label} (deaktiviert)`, disabled: true }]
                    : []),
                ]}
                onChange={props.onResponsible}
              />
            ) : (
              <span>{source.responsible ? `${source.responsible.label}${source.responsible.active ? "" : " (deaktiviert)"}` : "niemand"}</span>
            )}
            <span className="label">Verbindung</span>
            <HealthStatus source={source} canEdit={canEdit} />
            <span className="label">Synchronisiert</span>
            <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "2px 6px" }}>
              <span style={{ whiteSpace: "nowrap" }}>{formatRelative(source.lastSyncAt)}</span>
              {canEdit && (
                <Button size="compact-xs" variant="subtle" leftSection={<IconRefresh size={12} />} onClick={props.onSync} loading={props.busy} title="Jetzt synchronisieren">
                  Synchronisieren
                </Button>
              )}
            </span>
          </>
        )}
      </div>

      {full && oauth && (accessBroken || reconnectError) && (
        <Alert variant="light" color="red" p="sm" title="Anmeldung beim Anbieter erneuern">
          <Text size="sm" mb={canEdit ? "xs" : 0}>
            {reconnectError ?? "Der Anbieter lehnt den Zugang ab, z.B. weil die Anmeldung widerrufen wurde oder abgelaufen ist."}
          </Text>
          {canEdit && (
            <Button size="xs" onClick={startReconnect}>
              Neu verbinden
            </Button>
          )}
        </Alert>
      )}

      {full && source.accessWithoutSecondPerson && source.accessLevel === "execute" && (
        <Tooltip label="Es gab keine zweite Person, die ⚡ hätte freigeben können." withArrow>
          <Badge variant="outline" color="orange" size="sm" style={{ alignSelf: "flex-start" }}>
            ⚡ ohne zweite Person
          </Badge>
        </Tooltip>
      )}

      {full && source.pendingAccessLevel && (
        <Alert variant="light" color="orange" p="sm" title="⚡ Ausführen wartet auf Freigabe">
          <Text size="sm" mb="xs">
            {source.pendingAccessRequestedByLabel ?? "Ein Admin"} möchte diese Quelle auf „{ACCESS_LABELS[source.pendingAccessLevel]}“ stellen. Eine zweite Person
            gibt das frei. Bis dahin bleibt es bei „{ACCESS_LABELS[source.accessLevel]}“.
          </Text>
          <Group gap="xs">
            {source.pendingAccessRequestedBy !== props.viewer.id && (
              <Button size="xs" onClick={props.onApproveAccess} loading={props.busy}>
                Freigeben
              </Button>
            )}
            {canEdit && (
              <Button size="xs" variant="default" onClick={props.onDiscardAccess} loading={props.busy}>
                Verwerfen
              </Button>
            )}
          </Group>
        </Alert>
      )}

      {full && (props.installHint || notInstalled) && source.installUrl && (
        <Alert variant="light" p="sm" title={notInstalled ? "App noch nicht installiert" : "Letzter Schritt"}>
          <Text size="sm" mb="xs">
            Installieren Sie die App bei GitHub und wählen Sie dort die Repositories aus, die Data Town sehen soll. Danach hier synchronisieren.
          </Text>
          <Button size="xs" component="a" href={source.installUrl} target="_blank" rel="noreferrer" rightSection={<IconExternalLink size={12} />}>
            App bei GitHub installieren
          </Button>
        </Alert>
      )}

      {full && source.lastSyncError && (
        <Text size="sm" c="red">
          Letzte Synchronisierung fehlgeschlagen: {source.lastSyncError}
        </Text>
      )}

      {classifyFirst && <SourceClassify source={source} canEdit={canEdit} />}

      <div className={mode === "none" ? "dt-areas-off" : undefined} style={{ display: "flex", flexDirection: "column" }}>
        {!classifyFirst && source.objects.length > 10 && (
          <TextInput
            size="xs"
            mb={6}
            placeholder={`${source.objects.length} Objekte durchsuchen`}
            leftSection={<IconSearch size={13} />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            aria-label="Objekte durchsuchen"
          />
        )}
        {!classifyFirst && (
          <div className="dt-table-head">
            <InfoLabel info={areaHelp}>Bereich</InfoLabel>
            {areaMode ? <GlobalToggles source={source} canEdit={canEdit} busy={props.busy} onSet={props.onSetAccess} /> : <ToggleHeads />}
          </div>
        )}
        {rows.length === 0 && (
          <Text size="sm" c="dimmed" py="sm">
            {query ? "Nichts gefunden." : source.kind === "github" ? "Noch keine Objekte. Nach der Installation der App synchronisieren." : "Noch keine Objekte."}
          </Text>
        )}
        {!classifyFirst && rows.map(({ object, depth, label }) => {
          const grant = grants.get(object.id);
          const level = grantLevel(grant);
          const states = toggleStates(object, level);
          const greyed = object.missing;
          const ownRow = grant !== undefined && !grant.inherited;
          // „Wie global“ gibt ein persönliches Postfach nur der Person, der es gehört.
          const foreign = mode === "global" && object.ownerUserId !== null && object.ownerUserId !== person?.id;
          const editable = canEdit && mode === "custom";
          return (
              <div
                key={object.id}
                className={`dt-area-row${depth > 0 ? " child" : ""}`}
                style={{ opacity: greyed ? 0.45 : 1, ...(depth > 0 ? ({ "--depth": depth } as React.CSSProperties) : {}) }}
              >
                <span className="dt-area-name">
                  <KindIcon object={object} />
                  {areaMode && object.area ? (
                    <AreaDetails
                      source={source}
                      object={object}
                      label={label}
                      canEdit={canEdit}
                      busy={props.busy}
                      onSet={(disabledActions) => props.onSetArea(object.id, object.area!.level ?? "none", disabledActions)}
                    />
                  ) : (
                    <span className="text" title={object.name}>
                      {label}
                    </span>
                  )}
                  {canEdit && canRename(object) && <RenameFolder object={object} />}
                  {depth === 0 && ownerName(object) && <span className="dt-tag">{ownerName(object)}</span>}
                  {object.missing && <span className="dt-tag">verschwunden</span>}
                </span>
                {areaMode && object.area && (
                  <AreaToggles
                    object={object}
                    canEdit={canEdit}
                    busy={props.busy}
                    onSet={(level) => props.onSetArea(object.id, level)}
                  />
                )}
                {person && (
                  <span className="dt-toggles" style={{ gap: 4 }}>
                    {editable && object.parentId && ownRow ? (
                      <Tooltip label="Zurück auf das Recht vom Ordner darüber" withArrow>
                        <button type="button" className="dt-reset" aria-label={`${object.name}: Recht wieder erben`} disabled={props.busy} onClick={() => props.onSetGrant(object.id, "inherit")}>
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
                        state={foreign ? "na" : states[target]}
                        inherited={grant?.inherited ?? false}
                        reason={reasonFor(object, target, level) ?? (foreign ? "persönliches Postfach, nur mit „Angepasst“" : null)}
                        disabled={!editable || props.busy}
                        onToggle={() => props.onSetGrant(object.id, nextLevel(level, target))}
                      />
                    ))}
                  </span>
                )}
              </div>
          );
        })}
      </div>

      {full && source.accounts && (
        <Accounts source={source} accounts={source.accounts} residents={props.residents} canEdit={canEdit} busy={props.busy} onAccount={props.onAccount} />
      )}

      <StartStopModal
        opened={stopping}
        title={`Quelle „${source.name}“ stoppen?`}
        description="Ihre Werkzeuge werden keiner KI mehr angeboten, laufende Aufrufe dürfen enden. Synchronisierung und Gesundheitsprüfung pausieren."
        allowRevoke={false}
        busy={props.busy}
        onClose={() => setStopping(false)}
        onConfirm={async (reason) => (await props.onStop(reason)) && setStopping(false)}
      />
      {source.stop && (
        <EndStopModal
          opened={ending}
          title={`Not-Aus für „${source.name}“ aufheben`}
          busy={props.busy}
          onClose={() => setEnding(false)}
          onConfirm={async (reason) => (await props.onEndStop(source.stop!.id, reason)) && setEnding(false)}
        />
      )}
    </section>
  );
}

const AREA_TOGGLE_REASON = "Bereich";

/**
 * Ampel der Quelle mit Info-Symbol. Beim Überfahren zeigt eine Karte alle Prüfungen, auffällige zuerst, mit Text.
 * Eine HoverCard statt eines Tooltips, damit der Link „Rechte bei GitHub anpassen“ anklickbar bleibt.
 */
function HealthStatus({ source, canEdit }: { source: CitySource; canEdit: boolean }) {
  const health = source.health;
  const rank = { red: 0, yellow: 1, green: 2 } as const;
  const checks = [...(source.healthChecks ?? [])].sort((a, b) => rank[a.status] - rank[b.status]);
  return (
    <HoverCard width={300} position="bottom-start" withArrow shadow="md" openDelay={100} closeDelay={150}>
      <HoverCard.Target>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, alignSelf: "center", cursor: "default" }}>
          <span className="dt-dot large" style={{ background: health === "unknown" ? "#FFFFFF" : HEALTH_COLORS[health], border: health === "unknown" ? "1.5px solid #A1A1AA" : undefined }} />
          {HEALTH_LABELS[health]}
          <IconInfoCircle size={14} style={{ color: "var(--dt-faint)" }} />
        </span>
      </HoverCard.Target>
      <HoverCard.Dropdown p="sm">
        {checks.length === 0 ? (
          <Text size="sm" c="dimmed">
            Noch nicht geprüft. Die Prüfung läuft bei jeder Synchronisierung.
          </Text>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {checks.map((check) => (
              <div key={check.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
                <span className="dt-dot large" style={{ background: HEALTH_COLORS[check.status], marginTop: 5, flexShrink: 0 }} />
                <span>
                  <b style={{ fontWeight: 500 }}>{check.label}</b>
                  {check.message && <span style={{ color: "var(--dt-text-2)" }}>: {check.message}</span>}
                  {check.id === "permissions" && check.status !== "green" && source.permissionsUrl && canEdit && (
                    <>
                      {" "}
                      <a href={source.permissionsUrl} target="_blank" rel="noreferrer" style={{ color: "var(--dt-accent)", whiteSpace: "nowrap" }}>
                        Rechte bei GitHub anpassen <IconExternalLink size={11} style={{ verticalAlign: -1 }} />
                      </a>
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </HoverCard.Dropdown>
    </HoverCard>
  );
}

/**
 * „Global“ der Quelle in der Kopfzeile der Bereiche, als dieselben drei Schalter wie bei den Bereichen: Der angeklickte Schalter wird die Stufe,
 * „Lesen“ ist das Mindeste.
 */
function GlobalToggles({ source, canEdit, busy, onSet }: { source: CitySource; canEdit: boolean; busy: boolean; onSet: (level: ActionLevel) => void }) {
  const rank = LEVEL_RANK[source.accessLevel];
  const max = source.maxAccessLevel ?? "execute";
  const lock = sourceLock(source.objects);
  const state = (target: ActionLevel): ToggleState =>
    lock ? "na" : rank >= LEVEL_RANK[target] ? "on" : LEVEL_RANK[target] <= LEVEL_RANK[max] ? "off" : "na";
  return (
    <span className="dt-toggles" style={{ gap: 4 }}>
      {(["read", "draft", "execute"] as const).map((target) => (
        <RightToggle
          key={target}
          level={target}
          objectName="Global, ganze Quelle"
          state={state(target)}
          reason={lock ?? `Diese Quelle geht höchstens bis „${ACCESS_LABELS[max]}“`}
          disabled={!canEdit || busy || (target === "read" && rank === 1)}
          onToggle={() => {
            const next = nextLevel(source.accessLevel, target) ?? "read";
            if (next !== source.accessLevel) onSet(next);
          }}
        />
      ))}
    </span>
  );
}

/** Schalter 👁 ✏️ ⚡ der Admin-Ebene für einen Bereich, mit Zurück-Pfeil. */
function AreaToggles({
  object,
  canEdit,
  busy,
  onSet,
}: {
  object: CityObject;
  canEdit: boolean;
  busy: boolean;
  onSet: (level: AreaLevel | "inherit") => void;
}) {
  const area = object.area!;
  const rank = area.level ? LEVEL_RANK[area.level] : 0;
  const possible = { read: area.canRead, draft: area.canWrite, execute: area.canExecute };
  const reasons = { read: area.readReason, draft: area.writeReason, execute: area.executeReason };
  const locked = classificationLock(object) !== null;
  const state = (target: ActionLevel): ToggleState => (locked ? "na" : rank >= LEVEL_RANK[target] ? "on" : possible[target] ? "off" : "na");
  const inheritedLabel = area.inheritedFrom === "source" ? "wie die Quelle" : "wie der Ordner darüber";
  return (
    <span className="dt-toggles" style={{ gap: 4 }}>
      {canEdit && area.own ? (
        <Tooltip label={object.parentId ? "Zurück auf den Ordner darüber" : "Zurück auf „Global“ der Quelle"} withArrow>
          <button type="button" className="dt-reset" aria-label={`${object.name}: ${object.parentId ? "wie der Ordner darüber" : "wie Global"}`} disabled={busy} onClick={() => onSet("inherit")}>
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
          objectName={`${object.name} (${AREA_TOGGLE_REASON}${area.own ? "" : `, ${inheritedLabel}`})`}
          state={state(target)}
          inherited={!area.own}
          reason={reasons[target]}
          disabled={!canEdit || busy}
          onToggle={() => onSet(nextLevel(area.level, target) ?? "none")}
        />
      ))}
    </span>
  );
}

/**
 * Name eines Bereichs mit seinen einzelnen Aktionen als Tooltip: öffnet beim Überfahren, Klick oder Enter hält ihn
 * offen (Tastatur und Touch). Ein Popover, weil sich die Aktionen darin abschalten lassen.
 */
function AreaDetails(props: { source: CitySource; object: CityObject; label: string; canEdit: boolean; busy: boolean; onSet: (disabledActions: string[]) => void }) {
  const { object, label } = props;
  const [open, setOpen] = useState<"hover" | "pinned" | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const hover = (over: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen((current) => (current === "pinned" ? current : over ? "hover" : null)), over ? 250 : 200);
  };
  return (
    <Popover opened={open !== null} onDismiss={() => setOpen(null)} position="left" withArrow shadow="md" width={300} trapFocus={open === "pinned"} returnFocus>
      <Popover.Target>
        <button
          type="button"
          className="dt-area-details"
          aria-label={`${object.name}: einzelne Aktionen`}
          onMouseEnter={() => hover(true)}
          onMouseLeave={() => hover(false)}
          onClick={() => {
            window.clearTimeout(timer.current);
            setOpen((current) => (current === "pinned" ? null : "pinned"));
          }}
        >
          <span className="text">{label}</span>
        </button>
      </Popover.Target>
      <Popover.Dropdown p="sm" onMouseEnter={() => hover(true)} onMouseLeave={() => hover(false)}>
        <Text size="sm" fw={500} mb={8} style={{ overflowWrap: "anywhere" }}>
          {object.name}
        </Text>
        <AreaActions {...props} />
      </Popover.Dropdown>
    </Popover>
  );
}

/** Einzelne Aktionen eines Bereichs, gruppiert nach Stufe. Aktionen über der Grenze des Bereichs sind ausgegraut. */
function AreaActions({
  source,
  object,
  canEdit,
  busy,
  onSet,
}: {
  source: CitySource;
  object: CityObject;
  canEdit: boolean;
  busy: boolean;
  onSet: (disabledActions: string[]) => void;
}) {
  const area = object.area!;
  const lock = classificationLock(object);
  const rank = !lock && area.level ? LEVEL_RANK[area.level] : 0;
  const disabled = new Set(area.disabledActions);
  return (
    <div className="dt-area-actions">
      {(["read", "draft", "execute"] as const).map((level) => {
        const actions = source.actions.filter((action) => action.level === level && (!action.objectKinds || action.objectKinds.includes(object.kind)));
        if (actions.length === 0) return null;
        const open = rank >= LEVEL_RANK[level];
        return (
          <div key={level} className="dt-area-actions-row">
            <span style={{ color: "var(--dt-muted)", paddingTop: 2 }} title={open ? undefined : (lock ?? "Stufe im Bereich aus")}>
              <LevelIcon level={level} size={13} />
            </span>
            <span style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px" }}>
              {actions.map((action) => (
                <Checkbox
                  key={action.id}
                  size="xs"
                  label={action.unavailable ? `${action.label} (nicht möglich: ${action.unavailable})` : action.label}
                  checked={open && !disabled.has(action.id) && !action.unavailable}
                  disabled={!canEdit || busy || !open || Boolean(action.unavailable)}
                  onChange={(event) => {
                    const next = new Set(disabled);
                    if (event.currentTarget.checked) next.delete(action.id);
                    else next.add(action.id);
                    onSet([...next].sort());
                  }}
                />
              ))}
            </span>
          </div>
        );
      })}
      {!area.own && (
        <Text size="xs" c="dimmed">
          {area.inheritedFrom === "source" ? "Gilt wie „Global“ der Quelle." : "Übernommen vom Ordner darüber."} Eine Änderung gilt ab hier für alles darunter.
        </Text>
      )}
    </div>
  );
}

const CHECK_LABELS: Record<SourceAccount["checkStatus"], string> = {
  unknown: "ungeprüft",
  ok: "Passwort ok",
  invalid: "Passwort abgelehnt",
  missing: "Passwort fehlt",
};

/**
 * Kontozuordnung einer Mail-Quelle: welche Person welches Postfach hat, gemeinsame Postfächer, App-Passwörter.
 * Zugeordnet wird automatisch über die E-Mail-Adresse; hier ändert oder entfernt der Admin das.
 */
function Accounts({
  source,
  accounts,
  residents,
  canEdit,
  busy,
  onAccount,
}: {
  source: CitySource;
  accounts: SourceAccount[];
  residents: Resident[];
  canEdit: boolean;
  busy: boolean;
  onAccount: SourcePopupProps["onAccount"];
}) {
  const [form, setForm] = useState<{ userId: string; login: string; password: string } | null>(null);
  const appPasswords = source.mode === "app_password";
  const active = accounts.filter((account) => account.state === "active");
  const removed = accounts.filter((account) => account.state === "removed");
  const linked = new Set(active.map((account) => account.userId).filter(Boolean));
  const people = residents.filter((resident) => resident.active && (!linked.has(resident.id) || resident.id === form?.userId));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form) return;
    const ok =
      form.userId === "shared"
        ? await onAccount("post", "/shared", { login: form.login, ...(appPasswords ? { password: form.password } : {}) }, `Gemeinsames Postfach ${form.login} angelegt.`)
        : await onAccount("put", `/user/${form.userId}`, { login: form.login }, `Postfach ${form.login} zugeordnet.`);
    if (ok) setForm(null);
  };

  return (
    <div className="dt-accounts">
      <div className="dt-table-head">
        <span>Postfächer</span>
        <span>{appPasswords ? "App-Passwort pro Person" : source.kind === "exchange" ? "Dienstkonto" : "Master-User"}</span>
      </div>
      {active.length === 0 && (
        <Text size="xs" c="dimmed" py="sm">
          {appPasswords
            ? "Noch kein Postfach. Jede Person hinterlegt ihr App-Passwort unter „Mein Konto“, dann wird ihr Postfach über die E-Mail-Adresse zugeordnet."
            : "Noch kein Postfach. Beim Synchronisieren ordnet Data Town Postfächer über die E-Mail-Adresse zu."}
        </Text>
      )}
      {active.map((account) => (
        <div key={account.id} className="dt-account-row">
          <span className="who">
            <b style={{ fontWeight: 500 }}>{account.userLabel ?? "Gemeinsam"}</b> <span style={{ color: "var(--dt-muted)" }}>{account.login}</span>
          </span>
          <span className="dt-tag">{account.userId ? (account.origin === "auto" ? "automatisch" : "von Hand") : "gemeinsam"}</span>
          {appPasswords && (
            <span className={`dt-tag${account.checkStatus === "ok" ? "" : " warn"}`}>{account.hasSecret ? CHECK_LABELS[account.checkStatus] : "Passwort fehlt"}</span>
          )}
          {canEdit && (
            <Menu position="bottom-end" shadow="xl">
              <Menu.Target>
                <button type="button" className="dt-close" aria-label={`Aktionen für ${account.login}`}>
                  <IconDots size={14} />
                </button>
              </Menu.Target>
              <Menu.Dropdown>
                {account.userId && <Menu.Item onClick={() => setForm({ userId: account.userId!, login: account.login, password: "" })}>Postfach ändern</Menu.Item>}
                {appPasswords && account.hasSecret && (
                  <Menu.Item onClick={() => void onAccount("post", `/${account.id}/revoke-secret`, {}, "App-Passwort widerrufen.")}>App-Passwort widerrufen</Menu.Item>
                )}
                <Menu.Item
                  color="red"
                  onClick={() =>
                    void (account.userId
                      ? onAccount("delete", `/user/${account.userId}`, undefined, "Zuordnung entfernt.")
                      : onAccount("delete", `/shared/${account.id}`, undefined, "Gemeinsames Postfach entfernt."))
                  }
                >
                  {account.userId ? "Zuordnung entfernen" : "Postfach entfernen"}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
        </div>
      ))}
      {removed.length > 0 && (
        <Text size="xs" c="dimmed" pt={6}>
          Entfernt (wird nicht neu zugeordnet): {removed.map((account) => `${account.userLabel ?? "?"} (${account.login})`).join(", ")}
        </Text>
      )}
      {canEdit &&
        (form ? (
          <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 10 }}>
            <Select
              size="xs"
              label="Für"
              data={[
                { value: "shared", label: "Gemeinsames Postfach (info@, rechnung@ …)" },
                ...people.map((resident) => ({ value: resident.id, label: `${resident.name} (${resident.email})` })),
              ]}
              value={form.userId}
              onChange={(value) => {
                const resident = residents.find((candidate) => candidate.id === value);
                setForm({ ...form, userId: value ?? "shared", login: form.login || resident?.email || "" });
              }}
              allowDeselect={false}
            />
            <TextInput size="xs" label={source.kind === "exchange" ? "Postfach (E-Mail-Adresse)" : "Postfach (Login)"} value={form.login} onChange={(event) => setForm({ ...form, login: event.currentTarget.value })} required />
            {appPasswords && form.userId === "shared" && (
              <PasswordInput size="xs" label="Passwort des Postfachs" value={form.password} onChange={(event) => setForm({ ...form, password: event.currentTarget.value })} required />
            )}
            {appPasswords && form.userId !== "shared" && (
              <Text size="xs" c="dimmed">
                Das App-Passwort hinterlegt die Person selbst unter „Mein Konto“.
              </Text>
            )}
            <Group gap="xs">
              <Button size="xs" type="submit" loading={busy}>
                Prüfen und speichern
              </Button>
              <Button size="xs" variant="default" onClick={() => setForm(null)}>
                Abbrechen
              </Button>
            </Group>
          </form>
        ) : (
          <div style={{ paddingTop: 6 }}>
            <Button variant="subtle" size="compact-sm" leftSection={<IconPlus size={14} />} onClick={() => setForm({ userId: "shared", login: "", password: "" })}>
              Postfach zuordnen
            </Button>
          </div>
        ))}
    </div>
  );
}
