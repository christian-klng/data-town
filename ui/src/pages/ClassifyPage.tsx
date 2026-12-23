import { ActionIcon, Alert, Button, Group, Loader, Modal, SegmentedControl, Text, TextInput, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconChevronDown, IconChevronRight, IconRefresh, IconSearch, IconWorld } from "@tabler/icons-react";
import { useMemo, useRef, useState } from "react";
import { api, ApiError, CLASSIFICATION_LABELS, CLASSIFICATIONS, formatRelative, type Classification, type CityObject, type CitySource, type Me } from "../api";
import { planBulk, undoSteps, type BulkPlan, type ClassifyValue } from "../city/classify";
import { sourceIcon } from "../city/CityMap";
import { ClassBadges, ClassDot, InfoLabel } from "../city/parts";
import { treeRows } from "../city/tree";
import { useCity } from "../shell";

/** So viele Objekte nimmt die Schnittstelle auf einmal an. */
const MAX_IDS = 1000;

const HELP =
  "Nicht eingestufte und gesperrte Objekte sieht die KI nicht. Ein Klick an der Quelle stuft alle ein, die dort noch offen sind. Ordner erben die Stufe des Ordners darüber, bis Sie eine eigene setzen. Die Weltkugel heißt: in der Quelle öffentlich. Fehlt sie, ist das keine Garantie, denn Data Town sieht nicht jede Freigabe.";

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const names = (objects: CityObject[]) =>
  objects.length > 3 ? `${objects.slice(0, 3).map((object) => object.name).join(", ")} und ${objects.length - 3} weitere` : objects.map((object) => object.name).join(", ");

interface SourceGroup {
  source: CitySource;
  /** Treffer von Filter und Suche. Nur für sie gilt der Klick an der Quelle. */
  matches: CityObject[];
  /** Treffer und die Ordner darüber. */
  visible: CityObject[];
}

/** Alle Objekte, gruppiert nach Quelle. Ein Klick stuft ein Objekt ein oder alle offenen einer Quelle. */
export function ClassifyPage({ me }: { me: Me }) {
  const { city, error, reload } = useCity();
  const canEdit = me.user.role === "admin";
  const [filter, setFilter] = useState<"all" | Classification>("all");
  const [query, setQuery] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  /** Quelle oder Objekt, bei dem gerade alle Stufen zur Wahl stehen, obwohl schon eine gilt. */
  const [choosing, setChoosing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ source: CitySource; value: Classification; plan: BulkPlan<CityObject> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState<Set<string>>(new Set());
  /** Nur die letzte Änderung lässt sich zurücknehmen, sonst überschreibt ein älterer Hinweis eine neuere. */
  const undoNotice = useRef<string | null>(null);

  // Persönliche Postfächer stehen hier nur als Anzahl (KONZEPT.md, Abschnitt 8).
  const sources = useMemo(
    () => (city?.sources ?? []).map((source) => ({ ...source, objects: source.objects.filter((object) => !object.ownerUserId && !object.missing) })),
    [city],
  );
  const needle = query.trim().toLowerCase();
  const filtering = filter !== "all" || needle !== "";

  const groups = useMemo<SourceGroup[]>(
    () =>
      sources
        .map((source) => {
          const matches = source.objects.filter(
            (object) => (filter === "all" || object.classification === filter) && (!needle || `${object.name} ${source.name}`.toLowerCase().includes(needle)),
          );
          const byId = new Map(source.objects.map((object) => [object.id, object]));
          const ids = new Set<string>();
          for (const match of matches) {
            let current: CityObject | undefined = match;
            while (current && !ids.has(current.id)) {
              ids.add(current.id);
              current = current.parentId ? byId.get(current.parentId) : undefined;
            }
          }
          return { source, matches, visible: source.objects.filter((object) => ids.has(object.id)) };
        })
        // Ohne Filter auch leere Quellen: Dort hilft oft das Synchronisieren.
        .filter((group) => group.matches.length > 0 || !filtering)
        .sort((a, b) => a.source.name.localeCompare(b.source.name, "de")),
    [sources, filter, needle, filtering],
  );

  const counts = useMemo(() => {
    const result: Record<string, number> = { all: 0 };
    for (const source of sources)
      for (const object of source.objects) {
        result.all = (result.all ?? 0) + 1;
        result[object.classification] = (result[object.classification] ?? 0) + 1;
      }
    return result;
  }, [sources]);

  const personalCount = (city?.sources ?? []).reduce(
    (sum, source) => sum + source.objects.filter((object) => object.ownerUserId && !object.parentId && !object.missing).length,
    0,
  );

  if (error && !city) return <Alert color="red">{error}</Alert>;
  if (!city) return <Loader />;

  // Beim Filtern ist alles aufgeklappt, sonst nur eine einzelne Quelle. Beides merkt sich die Seite getrennt.
  const toggleKey = (id: string) => (filtering ? `filter:${id}` : id);
  const isOpen = (id: string, fallback: boolean) => toggled[toggleKey(id)] ?? (filtering || fallback);
  const setOpen = (id: string, open: boolean) => setToggled((current) => ({ ...current, [toggleKey(id)]: open }));

  const sync = async (source: CitySource) => {
    setSyncing((current) => new Set(current).add(source.id));
    try {
      const { result } = await api.post<{ result: { added?: string[]; error?: string | null } }>(`/api/admin/sources/${source.id}/sync`);
      const added = result.added?.length ?? 0;
      if (result.error) notifications.show({ color: "red", message: `${source.name}: Synchronisierung fehlgeschlagen. ${result.error}` });
      else notifications.show({ color: "brand", message: `${source.name} synchronisiert${added > 0 ? `, ${count(added, "neues Objekt", "neue Objekte")}` : ""}.` });
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
    } finally {
      await reload();
      setSyncing((current) => new Set([...current].filter((id) => id !== source.id)));
    }
  };

  const send = async (steps: { ids: string[]; classification: ClassifyValue }[]) => {
    setBusy(true);
    try {
      for (const { ids, classification } of steps)
        for (let start = 0; start < ids.length; start += MAX_IDS)
          await api.post("/api/admin/objects/classify", { ids: ids.slice(start, start + MAX_IDS), classification });
      return true;
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
      return false;
    } finally {
      await reload();
      setBusy(false);
    }
  };

  const classify = async (objects: CityObject[], classification: ClassifyValue, message: string) => {
    const undo = undoSteps(objects);
    setChoosing(null);
    if (undoNotice.current) notifications.hide(undoNotice.current);
    if (!(await send([{ ids: objects.map((object) => object.id), classification }]))) return;
    const id = notifications.show({
      color: "brand",
      autoClose: 10_000,
      message: (
        <Group justify="space-between" wrap="nowrap" gap="sm">
          <span>{message}</span>
          <Button
            size="compact-sm"
            variant="default"
            style={{ flexShrink: 0 }}
            onClick={async () => {
              notifications.hide(id);
              if (await send(undo)) notifications.show({ color: "brand", message: "Rückgängig gemacht." });
            }}
          >
            Rückgängig
          </Button>
        </Group>
      ),
    });
    undoNotice.current = id;
  };

  const classifyObject = (object: CityObject, label: string, value: Classification) =>
    classify([object], value, `${label} eingestuft als ${CLASSIFICATION_LABELS[value]}.`);

  /** Abwählen: Ein Unterordner erbt wieder, ein oberstes Objekt ist wieder offen und damit gesperrt. */
  const clearObject = (object: CityObject, label: string) =>
    object.parentId
      ? classify([object], "inherit", `${label} erbt wieder vom Ordner darüber.`)
      : classify([object], "unclassified", `${label} ist nicht mehr eingestuft und für die KI gesperrt.`);

  const runPlan = (source: CitySource, value: Classification, plan: BulkPlan<CityObject>) =>
    classify(
      plan.targets,
      value,
      `${source.name}: ${count(plan.affected, "Objekt", "Objekte")} eingestuft als ${CLASSIFICATION_LABELS[value]}.` +
        (plan.skipped.length > 0 ? ` Wegen eines strengeren Vorschlags noch offen: ${names(plan.skipped)}.` : ""),
    );

  const classifySource = ({ source, matches }: SourceGroup, value: Classification) => {
    const plan = planBulk(matches, value);
    if (plan.targets.length === 0) {
      setChoosing(null);
      notifications.show({ color: "brand", message: `${source.name}: Hier ist nichts zu ändern.` });
    } else if (plan.overwrites) setConfirm({ source, value, plan });
    else void runPlan(source, value, plan);
  };

  const confirmBlocked = confirm?.plan.targets.filter((object) => object.classification === "blocked").length ?? 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Group justify="space-between" wrap="wrap">
        <InfoLabel info={HELP}>
          <SegmentedControl
            value={filter}
            onChange={(value) => setFilter(value as typeof filter)}
            data={[
              { value: "all", label: `Alle ${counts.all ?? 0}` },
              ...CLASSIFICATIONS.map((value) => ({
                value,
                label: (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <ClassDot value={value} />
                    {CLASSIFICATION_LABELS[value]} {counts[value] ?? 0}
                  </span>
                ),
              })),
            ]}
          />
        </InfoLabel>
        <TextInput placeholder="Suchen" leftSection={<IconSearch size={14} />} value={query} onChange={(event) => setQuery(event.currentTarget.value)} w={240} aria-label="Objekte suchen" />
      </Group>

      {groups.map((group) => {
        const { source, matches, visible } = group;
        const open = isOpen(source.id, sources.length === 1);
        const openCount = matches.filter((object) => object.classification === "unclassified").length;
        const suggestions = matches.filter((object) => object.suggestion).length;
        const levels = new Set(matches.map((object) => object.classification));
        const matchIds = new Set(matches.map((object) => object.id));
        return (
          <section key={source.id} className="dt-class-group" aria-label={source.name}>
            <div className="dt-class-row head">
              <button type="button" className="dt-class-toggle" aria-expanded={open} onClick={() => setOpen(source.id, !open)}>
                {open ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                {sourceIcon(source.kind, 15)}
                <span style={{ fontWeight: 600 }}>{source.name}</span>
                <span className="dt-tag">
                  {filtering ? `${matches.length} Treffer` : count(matches.length, "Objekt", "Objekte")}
                  {matches.length > 0 && (openCount > 0 ? ` · ${openCount} offen` : " · alle eingestuft")}
                  {suggestions > 0 && ` · ${count(suggestions, "Vorschlag", "Vorschläge")}`}
                  {` · ${formatRelative(source.lastSyncAt)} synchronisiert`}
                </span>
              </button>
              {source.lastSyncError && (
                <span className="dt-tag warn" title={source.lastSyncError}>
                  Sync-Fehler
                </span>
              )}
              {canEdit && (
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="gray"
                  aria-label={`${source.name} synchronisieren`}
                  title="Jetzt synchronisieren"
                  loading={syncing.has(source.id)}
                  onClick={() => sync(source)}
                >
                  <IconRefresh size={13} />
                </ActionIcon>
              )}
              {matches.length > 0 && (
                <ClassBadges
                  name={filtering ? `Treffer in ${source.name}` : source.name}
                  value={openCount > 0 ? "unclassified" : levels.size === 1 ? [...levels][0]! : "mixed"}
                  editable={canEdit}
                  busy={busy}
                  choosing={choosing === source.id}
                  onChoose={(value) => setChoosing(value ? source.id : null)}
                  onPick={(value) => classifySource(group, value)}
                />
              )}
            </div>
            {open && renderRows()}
          </section>
        );

        function renderRows() {
          // Nur nach Namen: Sonst springt eine Zeile nach dem Klick weg und die nächste liegt unter dem Mauszeiger.
          const rows = treeRows(visible, (a, b) => a.name.localeCompare(b.name, "de"));
          let hiddenBelow = Infinity;
          return rows.map(({ object, depth, label }, index) => {
            if (depth > hiddenBelow) return null;
            hiddenBelow = Infinity;
            let end = index + 1;
            while (end < rows.length && rows[end]!.depth > depth) end++;
            const below = rows.slice(index + 1, end);
            const expanded = isOpen(object.id, false);
            if (below.length > 0 && !expanded) hiddenBelow = depth;
            const suggestionsBelow = expanded ? 0 : below.filter((row) => row.object.suggestion).length;
            const text = (
              <>
                <span className="dt-class-name">{label}</span>
                {below.length > 0 && !expanded && (
                  <span className="dt-tag">
                    {below.length} darunter{suggestionsBelow > 0 && ` · ${count(suggestionsBelow, "Vorschlag", "Vorschläge")}`}
                  </span>
                )}
              </>
            );
            return (
              <div key={object.id} className={`dt-class-row${matchIds.has(object.id) ? "" : " context"}`} style={{ paddingLeft: 12 + (depth + 1) * 22 }}>
                {below.length > 0 ? (
                  <button type="button" className="dt-class-toggle" aria-expanded={expanded} onClick={() => setOpen(object.id, !expanded)}>
                    {expanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                    {text}
                  </button>
                ) : (
                  <span className="dt-class-toggle leaf">{text}</span>
                )}
                {object.publicNote && (
                  <Tooltip label={object.publicNote} withArrow events={{ hover: true, focus: true, touch: true }}>
                    <span className="dt-class-public" role="img" aria-label={object.publicNote} tabIndex={0}>
                      <IconWorld size={14} stroke={1.8} />
                    </span>
                  </Tooltip>
                )}
                {object.suggestion && (
                  <button
                    type="button"
                    className="dt-suggest"
                    disabled={!canEdit || busy}
                    title={`Der Name deutet auf ${CLASSIFICATION_LABELS[object.suggestion]} hin.${canEdit ? " Klicken zum Übernehmen." : ""}`}
                    onClick={() => classifyObject(object, label, object.suggestion!)}
                  >
                    <ClassDot value={object.suggestion} />
                    Vorschlag: {CLASSIFICATION_LABELS[object.suggestion]}
                  </button>
                )}
                {object.looserThanParent && <span className="dt-tag warn">lockerer als darüber</span>}
                <ClassBadges
                  name={label}
                  value={object.classification}
                  inherited={object.inherited}
                  editable={canEdit}
                  busy={busy}
                  choosing={choosing === object.id}
                  onChoose={(value) => setChoosing(value ? object.id : null)}
                  onPick={(value) => classifyObject(object, label, value)}
                  onClear={() => clearObject(object, label)}
                />
              </div>
            );
          });
        }
      })}
      {groups.length === 0 && <Text c="dimmed">{counts.all ? "Nichts gefunden." : "Noch keine Objekte. Zuerst eine Quelle anbinden."}</Text>}

      {personalCount > 0 && (
        <Text size="sm" c="dimmed">
          Dazu {personalCount} {personalCount === 1 ? "persönliches Postfach" : "persönliche Postfächer"}. Sie sind beim Anlegen 🟡; Ausnahmen für einzelne Ordner
          setzen Sie im Stadtplan, wenn Sie die Person wählen, der das Postfach gehört.
        </Text>
      )}

      <Modal opened={confirm !== null} onClose={() => setConfirm(null)} title="Vorhandene Einstufung ändern?">
        {confirm && (
          <>
            <Text>
              {confirm.source.name}: {count(confirm.plan.affected, "Objekt wird", "Objekte werden")} {CLASSIFICATION_LABELS[confirm.value]} ({names(confirm.plan.targets)}).
              Eigene Stufen von Unterordnern bleiben.
            </Text>
            {confirmBlocked > 0 && (
              <Alert color="red" mt="sm">
                {count(confirmBlocked, "Objekt ist", "Objekte sind")} bisher gesperrt und {confirmBlocked === 1 ? "wird" : "werden"} damit freigegeben.
              </Alert>
            )}
            <Group justify="flex-end" mt="md">
              <Button variant="default" onClick={() => setConfirm(null)}>
                Abbrechen
              </Button>
              <Button
                onClick={() => {
                  setConfirm(null);
                  void runPlan(confirm.source, confirm.value, confirm.plan);
                }}
              >
                Ändern
              </Button>
            </Group>
          </>
        )}
      </Modal>
    </div>
  );
}
