import { Alert, Badge, Button, Group, Menu, Select, Text, TextInput, Tooltip } from "@mantine/core";
import { IconCheck, IconDots, IconExternalLink, IconPlayerStop, IconRefresh, IconSearch, IconX } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import {
  ACCESS_LABELS,
  formatRelative,
  grantLevel,
  type ActionLevel,
  type Classification,
  type CitySource,
  type Grant,
  type Resident,
  type Role,
} from "../api";
import { EndStopModal, StartStopModal } from "../components/StopDialogs";
import { HEALTH_COLORS, sourceIcon } from "./CityMap";
import { ClassDots, ClassPicker, nextLevel, reasonFor, RightToggle, ToggleHeads, toggleStates } from "./parts";

const HEALTH_LABELS = { green: "in Ordnung", yellow: "Hinweis", red: "gestört", unknown: "noch nicht geprüft" } as const;

export interface SourcePopupProps {
  source: CitySource;
  person: Resident | null;
  grants: Map<string, Grant>;
  canEdit: boolean;
  /** Prüfer und Admins sehen Zustand und Einstufung. */
  full: boolean;
  installHint: boolean;
  busy: boolean;
  viewer: { id: string; role: Role };
  onClose: () => void;
  onSetGrant: (objectId: string, level: ActionLevel | null) => void;
  onSetAccess: (level: ActionLevel) => void;
  onApproveAccess: () => void;
  onDiscardAccess: () => void;
  onStop: (reason: string) => Promise<boolean>;
  onEndStop: (stopId: string, reason: string) => Promise<boolean>;
  onClassify: (ids: string[], classification: Classification) => void;
  onSync: () => void;
  onRename: (name: string) => void;
  onDelete: () => void;
}

export function SourcePopup(props: SourcePopupProps) {
  const { source, person, grants, canEdit, full } = props;
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [ending, setEnding] = useState(false);

  const objects = useMemo(() => {
    const order = (c: Classification) => (c === "unclassified" ? 0 : c === "blocked" ? 2 : 1);
    return [...source.objects]
      .filter((object) => object.name.toLowerCase().includes(query.trim().toLowerCase()))
      .sort((a, b) => Number(a.missing) - Number(b.missing) || order(a.classification) - order(b.classification) || a.name.localeCompare(b.name, "de"));
  }, [source.objects, query]);

  const health = source.health;
  const checks = source.healthChecks ?? [];
  const problems = checks.filter((check) => check.status !== "green");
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
            Alle Objekte, Einstufungen und Rechte dieser Quelle werden gelöscht. Die App bei GitHub bleibt bestehen und lässt sich dort deinstallieren.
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
        <span className="label">Verbindung</span>
        <span className="dt-ellipsis">{source.connection}</span>
        <span className="label">Datenklassen</span>
        <ClassDots objects={source.objects} large />
        <span className="label">Einstellung</span>
        {canEdit ? (
          <Select
            size="xs"
            aria-label="Einstellung der Quelle"
            data={(Object.keys(ACCESS_LABELS) as ActionLevel[]).map((value) => ({ value, label: ACCESS_LABELS[value] }))}
            value={source.accessLevel}
            onChange={(value) => value && value !== source.accessLevel && props.onSetAccess(value as ActionLevel)}
            allowDeselect={false}
            disabled={props.busy}
          />
        ) : (
          <span>{ACCESS_LABELS[source.accessLevel]}</span>
        )}
        <span className="label">Ansicht</span>
        <span>{person ? `Rechte von ${person.name}` : full ? "Einstufung" : "Eigene Rechte"}</span>
        {full && (
          <>
            <span className="label">Zustand</span>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span className="dt-dot large" style={{ background: health === "unknown" ? "#FFFFFF" : HEALTH_COLORS[health], border: health === "unknown" ? "1.5px solid #A1A1AA" : undefined }} />
              {HEALTH_LABELS[health]}
            </span>
            <span className="label">Synchronisiert</span>
            <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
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

      {full && problems.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {problems.map((check) => (
            <div key={check.id} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
              <span className="dt-dot large" style={{ background: HEALTH_COLORS[check.status], marginTop: 5 }} />
              <span>
                <b style={{ fontWeight: 500 }}>{check.label}:</b> <span style={{ color: "var(--dt-text-2)" }}>{check.message}</span>
                {check.id === "permissions" && source.permissionsUrl && canEdit && (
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
      {full && source.lastSyncError && (
        <Text size="sm" c="red">
          Letzte Synchronisierung fehlgeschlagen: {source.lastSyncError}
        </Text>
      )}

      <div style={{ display: "flex", flexDirection: "column" }}>
        {source.objects.length > 10 && (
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
        <div className="dt-table-head">
          <span>Bereich</span>
          {person && <ToggleHeads />}
        </div>
        {objects.length === 0 && (
          <Text size="sm" c="dimmed" py="sm">
            {query ? "Nichts gefunden." : "Noch keine Objekte. Nach der Installation der App synchronisieren."}
          </Text>
        )}
        {objects.map((object) => {
          const level = grantLevel(grants.get(object.id));
          const states = toggleStates(object, level);
          const greyed = object.classification === "blocked" || object.missing;
          return (
            <div key={object.id} className="dt-area-row" style={{ opacity: greyed ? 0.45 : 1 }}>
              <span className="dt-area-name">
                <ClassPicker value={object.classification} editable={canEdit && !object.missing} onChange={(value) => props.onClassify([object.id], value)} />
                <span className="text" title={object.name}>
                  {object.name}
                </span>
                {object.classification === "unclassified" && !object.missing && full && (
                  <span style={{ fontSize: 11, color: "var(--dt-muted)", whiteSpace: "nowrap" }}>einstufen</span>
                )}
                {object.missing && <span style={{ fontSize: 11, color: "var(--dt-muted)", whiteSpace: "nowrap" }}>verschwunden</span>}
              </span>
              {person && (
                <span className="dt-toggles">
                  {(["read", "draft", "execute"] as const).map((target) => (
                    <RightToggle
                      key={target}
                      level={target}
                      objectName={object.name}
                      state={states[target]}
                      reason={reasonFor(object, target)}
                      disabled={!canEdit || props.busy}
                      onToggle={() => props.onSetGrant(object.id, nextLevel(level, target))}
                    />
                  ))}
                </span>
              )}
            </div>
          );
        })}
        {!person && full && (
          <Text size="xs" c="dimmed" py="sm">
            {canEdit ? "Bewohner wählen, um Rechte zu setzen." : "Bewohner wählen, um Rechte zu sehen."}
          </Text>
        )}
      </div>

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
