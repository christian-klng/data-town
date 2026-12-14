import { Alert, Badge, Button, Group, Menu, PasswordInput, Select, Text, TextInput, Tooltip } from "@mantine/core";
import { IconArrowBackUp, IconCheck, IconDots, IconExternalLink, IconPlayerStop, IconPlus, IconRefresh, IconSearch, IconX } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import {
  ACCESS_LABELS,
  CLASSIFICATION_LABELS,
  formatRelative,
  grantLevel,
  type ActionLevel,
  type Classification,
  type CitySource,
  type Grant,
  type Resident,
  type Role,
  type SourceAccount,
} from "../api";
import { EndStopModal, StartStopModal } from "../components/StopDialogs";
import { HEALTH_COLORS, sourceIcon } from "./CityMap";
import { ClassDot, ClassDots, ClassPicker, LEVEL_RANK, nextLevel, reasonFor, RightToggle, ToggleHeads, toggleStates } from "./parts";
import { isTree, treeRows, type TreeRow } from "./tree";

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
  /** Für die Kontozuordnung (Mail). */
  residents: Resident[];
  onClose: () => void;
  onSetGrant: (objectId: string, level: ActionLevel | null | "inherit") => void;
  onSetAccess: (level: ActionLevel) => void;
  onApproveAccess: () => void;
  onDiscardAccess: () => void;
  onStop: (reason: string) => Promise<boolean>;
  onEndStop: (stopId: string, reason: string) => Promise<boolean>;
  onClassify: (ids: string[], classification: Classification | "inherit") => void;
  onAccount: (method: "put" | "post" | "delete", path: string, body: unknown, success: string) => Promise<boolean>;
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

  const rows = useMemo((): TreeRow[] => {
    const order = (c: Classification) => (c === "unclassified" ? 0 : c === "blocked" ? 2 : 1);
    const needle = query.trim().toLowerCase();
    // Bäume (Postfach → Ordner) stehen in ihrer Ordnung, flache Listen wie bisher: ⬜ zuerst, 🔴 und Verschwundenes zuletzt.
    if (!needle && isTree(source.objects)) {
      return treeRows(source.objects, (a, b) => Number(a.missing) - Number(b.missing) || a.name.localeCompare(b.name, "de"));
    }
    return [...source.objects]
      .filter((object) => object.name.toLowerCase().includes(needle))
      .sort((a, b) => Number(a.missing) - Number(b.missing) || order(a.classification) - order(b.classification) || a.name.localeCompare(b.name, "de"))
      .map((object) => ({ object, depth: 0, label: object.name }));
  }, [source.objects, query]);
  const accessOptions = (Object.keys(ACCESS_LABELS) as ActionLevel[]).filter((value) => LEVEL_RANK[value] <= LEVEL_RANK[source.maxAccessLevel ?? "execute"]);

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
            Alle Objekte, Einstufungen und Rechte dieser Quelle werden gelöscht.{" "}
            {source.kind === "github"
              ? "Die App bei GitHub bleibt bestehen und lässt sich dort deinstallieren."
              : source.kind === "imap"
                ? "Am Mailserver ändert sich nichts. Hinterlegte Passwörter werden gelöscht."
                : "In der Nextcloud ändert sich nichts, auch die KI-Ablage bleibt."}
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
            data={accessOptions.map((value) => ({ value, label: ACCESS_LABELS[value] }))}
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
        {rows.length === 0 && (
          <Text size="sm" c="dimmed" py="sm">
            {query ? "Nichts gefunden." : source.kind === "github" ? "Noch keine Objekte. Nach der Installation der App synchronisieren." : "Noch keine Objekte."}
          </Text>
        )}
        {rows.map(({ object, depth, label }) => {
          const grant = grants.get(object.id);
          const level = grantLevel(grant);
          const states = toggleStates(object, level);
          const greyed = object.classification === "blocked" || object.missing;
          const ownRow = grant !== undefined && !grant.inherited;
          return (
            <div
              key={object.id}
              className={`dt-area-row${depth > 0 ? " child" : ""}`}
              style={{ opacity: greyed ? 0.45 : 1, ...(depth > 0 ? ({ "--depth": depth } as React.CSSProperties) : {}) }}
            >
              <span className="dt-area-name">
                <ClassPicker
                  value={object.classification}
                  editable={canEdit && !object.missing}
                  inheritable={object.parentId !== null}
                  inherited={object.inherited}
                  onChange={(value) => props.onClassify([object.id], value)}
                />
                <span className="text" title={object.name}>
                  {label}
                </span>
                {object.ownerUserId && depth === 0 && <span className="dt-tag">persönlich</span>}
                {object.personalSummary && (
                  <Tooltip label="Die Namen der Ordner in persönlichen Postfächern sehen nur Admins (für die Ausnahmen)." withArrow multiline w={240}>
                    <span className="dt-tag">
                      {object.personalSummary.folders} Ordner, {object.personalSummary.exceptions}{" "}
                      {object.personalSummary.exceptions === 1 ? "Ausnahme" : "Ausnahmen"}
                      {object.personalSummary.blocked > 0 ? ` (${object.personalSummary.blocked}× 🔴)` : ""}
                    </span>
                  </Tooltip>
                )}
                {object.kind === "ablage" && <span className="dt-tag">Schreibziel</span>}
                {object.classification === "unclassified" && !object.missing && full && !object.inherited && <span className="dt-tag">einstufen</span>}
                {object.missing && <span className="dt-tag">verschwunden</span>}
                {full && object.suggestion && !object.missing && (
                  <Tooltip label={`Der Name deutet auf ${CLASSIFICATION_LABELS[object.suggestion]} hin. Bis es übernommen ist, gilt die geerbte Stufe.${canEdit ? " Klicken übernimmt den Vorschlag." : ""}`} withArrow multiline w={240}>
                    <button
                      type="button"
                      className="dt-suggest"
                      disabled={!canEdit || props.busy}
                      onClick={() => props.onClassify([object.id], object.suggestion!)}
                      aria-label={`Vorschlag ${CLASSIFICATION_LABELS[object.suggestion]} für ${object.name} übernehmen`}
                    >
                      <ClassDot value={object.suggestion} />
                      Vorschlag
                    </button>
                  </Tooltip>
                )}
                {full && object.looserThanParent && (
                  <Tooltip label="Dieser Ordner ist lockerer eingestuft als der Ordner darüber." withArrow>
                    <span className="dt-tag warn">lockerer als darüber</span>
                  </Tooltip>
                )}
              </span>
              {person && (
                <span className="dt-toggles" style={{ gap: 4 }}>
                  {canEdit && object.parentId && ownRow ? (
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
                      state={states[target]}
                      inherited={grant?.inherited ?? false}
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
        {(source.hiddenPersonal ?? 0) > 0 && (
          <Text size="xs" c="dimmed" py="sm">
            {source.hiddenPersonal} {source.hiddenPersonal === 1 ? "persönliches Postfach" : "persönliche Postfächer"}
            {person ? " anderer Personen" : ""}. {full ? "Rechte darauf setzen Sie, wenn Sie die Person wählen, der es gehört." : ""}
          </Text>
        )}
        {!person && full && (
          <Text size="xs" c="dimmed" py="sm">
            {canEdit ? "Bewohner wählen, um Rechte zu setzen." : "Bewohner wählen, um Rechte zu sehen."}
          </Text>
        )}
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
        <span>{appPasswords ? "App-Passwort pro Person" : "Master-User"}</span>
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
            <TextInput size="xs" label="Postfach (Login)" value={form.login} onChange={(event) => setForm({ ...form, login: event.currentTarget.value })} required />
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
