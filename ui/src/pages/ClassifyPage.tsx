import { Alert, Button, Checkbox, Group, Loader, SegmentedControl, Table, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconSearch } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { api, ApiError, CLASSIFICATION_LABELS, CLASSIFICATIONS, type Classification, type Me } from "../api";
import { sourceIcon } from "../city/CityMap";
import { ClassDot, ClassPicker } from "../city/parts";
import { useCity } from "../shell";

const KIND_LABELS: Record<string, string> = { repo: "Repository", mailbox: "Postfach", folder: "Ordner", ablage: "KI-Ablage" };

/** Alle Objekte aller Quellen als Liste. ⬜ zuerst, mehrere auf einmal einstufen. */
export function ClassifyPage({ me }: { me: Me }) {
  const { city, error, reload } = useCity();
  const canEdit = me.user.role === "admin";
  const [filter, setFilter] = useState<"all" | Classification>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => {
    // Persönliche Postfächer stehen hier nur als Anzahl (KONZEPT.md, Abschnitt 8).
    const all = (city?.sources ?? []).flatMap((source) => source.objects.filter((object) => !object.ownerUserId).map((object) => ({ ...object, source })));
    const order = (c: Classification) => CLASSIFICATIONS.indexOf(c);
    const needle = query.trim().toLowerCase();
    return all
      .filter((row) => !row.missing)
      .filter((row) => filter === "all" || row.classification === filter)
      .filter((row) => !needle || `${row.name} ${row.source.name}`.toLowerCase().includes(needle))
      .sort((a, b) => order(a.classification) - order(b.classification) || a.source.name.localeCompare(b.source.name, "de") || a.name.localeCompare(b.name, "de"));
  }, [city, filter, query]);

  const counts = useMemo(() => {
    const result: Record<string, number> = { all: 0 };
    for (const source of city?.sources ?? [])
      for (const object of source.objects) {
        if (object.missing || object.ownerUserId) continue;
        result.all = (result.all ?? 0) + 1;
        result[object.classification] = (result[object.classification] ?? 0) + 1;
      }
    return result;
  }, [city]);

  const personalCount = (city?.sources ?? []).reduce(
    (sum, source) => sum + source.objects.filter((object) => object.ownerUserId && !object.parentId && !object.missing).length,
    0,
  );

  if (error && !city) return <Alert color="red">{error}</Alert>;
  if (!city) return <Loader />;

  const classify = async (ids: string[], classification: Classification | "inherit") => {
    setBusy(true);
    try {
      const { changed } = await api.post<{ changed: number }>("/api/admin/objects/classify", { ids, classification });
      notifications.show({
        color: "brand",
        message:
          classification === "inherit"
            ? `${changed} ${changed === 1 ? "Objekt erbt" : "Objekte erben"} wieder vom Ordner darüber.`
            : `${changed} ${changed === 1 ? "Objekt" : "Objekte"} eingestuft als ${CLASSIFICATION_LABELS[classification]}.`,
      });
      setSelected(new Set());
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
    } finally {
      await reload();
      setBusy(false);
    }
  };

  const visibleIds = rows.map((row) => row.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Text c="dimmed" maw={680}>
        Jedes Objekt hat genau eine Stufe. Neue Objekte aus der Synchronisierung sind ⬜ und für die KI gesperrt, bis ein Admin sie einstuft. 🔴 bleibt für die KI
        immer unsichtbar. Ordner erben die Stufe des Ordners darüber, bis Sie eine eigene setzen.
      </Text>
      <Group justify="space-between" wrap="wrap">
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
        <TextInput placeholder="Suchen" leftSection={<IconSearch size={14} />} value={query} onChange={(event) => setQuery(event.currentTarget.value)} w={240} aria-label="Objekte suchen" />
      </Group>

      {canEdit && (
        <Group
          gap="xs"
          p="xs"
          style={{ border: "1px solid var(--dt-border)", borderRadius: 8, background: selected.size > 0 ? "var(--dt-accent-soft)" : "#fafafb" }}
        >
          <Text fw={500} mr="xs" c={selected.size > 0 ? undefined : "dimmed"}>
            {selected.size > 0 ? `${selected.size} ausgewählt, einstufen als` : "Objekte auswählen, um mehrere auf einmal einzustufen"}
          </Text>
          {CLASSIFICATIONS.filter((value) => value !== "unclassified").map((value) => (
            <Button key={value} size="compact-sm" variant="default" leftSection={<ClassDot value={value} />} onClick={() => classify([...selected], value)} loading={busy} disabled={selected.size === 0}>
              {CLASSIFICATION_LABELS[value]}
            </Button>
          ))}
          <Button size="compact-sm" variant="subtle" onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
            Auswahl aufheben
          </Button>
        </Group>
      )}

      <Table highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            {canEdit && (
              <Table.Th w={36}>
                <Checkbox
                  size="xs"
                  aria-label="Alle auswählen"
                  checked={allSelected}
                  indeterminate={!allSelected && visibleIds.some((id) => selected.has(id))}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(visibleIds))}
                />
              </Table.Th>
            )}
            <Table.Th>Einstufung</Table.Th>
            <Table.Th>Objekt</Table.Th>
            <Table.Th>Quelle</Table.Th>
            <Table.Th>Art</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((row) => (
            <Table.Tr key={row.id} bg={selected.has(row.id) ? "var(--dt-accent-soft)" : undefined} style={{ opacity: row.classification === "blocked" ? 0.6 : 1 }}>
              {canEdit && (
                <Table.Td>
                  <Checkbox size="xs" aria-label={`${row.name} auswählen`} checked={selected.has(row.id)} onChange={() => toggle(row.id)} />
                </Table.Td>
              )}
              <Table.Td>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <ClassPicker
                    value={row.classification}
                    editable={canEdit}
                    inheritable={row.parentId !== null}
                    inherited={row.inherited}
                    onChange={(value) => classify([row.id], value)}
                  />
                  <span style={{ color: row.classification === "unclassified" ? "var(--dt-muted)" : undefined }}>{CLASSIFICATION_LABELS[row.classification]}</span>
                  {row.inherited && <span className="dt-tag">geerbt</span>}
                </span>
              </Table.Td>
              <Table.Td fw={500}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  {row.name}
                  {row.suggestion && (
                    <button
                      type="button"
                      className="dt-suggest"
                      disabled={!canEdit || busy}
                      title={`Der Name deutet auf ${CLASSIFICATION_LABELS[row.suggestion]} hin.`}
                      onClick={() => classify([row.id], row.suggestion!)}
                    >
                      <ClassDot value={row.suggestion} />
                      {canEdit ? `Vorschlag übernehmen` : "Vorschlag"}
                    </button>
                  )}
                  {row.looserThanParent && <span className="dt-tag warn">lockerer als darüber</span>}
                </span>
              </Table.Td>
              <Table.Td>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--dt-text-2)" }}>
                  {sourceIcon(row.source.kind, 13)}
                  {row.source.name}
                </span>
              </Table.Td>
              <Table.Td c="dimmed">{KIND_LABELS[row.kind] ?? row.kind}</Table.Td>
            </Table.Tr>
          ))}
          {rows.length === 0 && (
            <Table.Tr>
              <Table.Td colSpan={5} c="dimmed">
                {counts.all ? "Nichts gefunden." : "Noch keine Objekte. Zuerst eine Quelle anbinden."}
              </Table.Td>
            </Table.Tr>
          )}
        </Table.Tbody>
      </Table>
      {personalCount > 0 && (
        <Text size="sm" c="dimmed">
          Dazu {personalCount} {personalCount === 1 ? "persönliches Postfach" : "persönliche Postfächer"}. Sie sind beim Anlegen 🟡; Ausnahmen für einzelne Ordner
          setzen Sie im Stadtplan, wenn Sie die Person wählen, der das Postfach gehört.
        </Text>
      )}
    </div>
  );
}
