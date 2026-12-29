import { Alert, Anchor, Badge, Button, Center, Checkbox, Group, Loader, Modal, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useState } from "react";
import { ACCESS_MODE_LABELS } from "../../../src/shared/access";
import type { AccessReviewPerson } from "../../../src/shared/security";
import { api, ApiError, formatRelative } from "../api";
import { InfoLabel } from "../city/parts";

/**
 * Zugriffsprüfung (KONZEPT.md, Abschnitt 17): Ein Admin hakt jede Person ab. Der Haken gilt für genau den Stand, den er
 * gesehen hat (Prüfwert); ändert sich dazwischen etwas, fällt der Haken weg.
 */

const ROLE_LABELS = { admin: "Admin", pruefer: "Prüfer", mitarbeiter: "Mitarbeiter" } as const;
const CHANGE_LABELS = { new: "neu", changed: "geändert", same: "unverändert" } as const;
const MCP_STATUS_LABELS = { pending: "wartet auf Freigabe", active: "aktiv", disabled: "gesperrt" } as const;

export function AccessReviewModal({ onSaved, onClose }: { onSaved: () => void; onClose: () => void }) {
  const [people, setPeople] = useState<AccessReviewPerson[] | null>(null);
  /** Abgehakt: Person → Prüfwert zum Zeitpunkt des Hakens. */
  const [seen, setSeen] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPeople((await api.get<{ people: AccessReviewPerson[] }>("/api/admin/security/access-review")).people);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const checked = (people ?? []).filter((person) => seen[person.userId] === person.hash);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/admin/security/access-review", { seen: Object.fromEntries(checked.map((person) => [person.userId, person.hash])) });
      notifications.show({ color: "brand", message: "Zugriffsprüfung gespeichert." });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
      if (err instanceof ApiError && err.status === 409) await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      opened
      onClose={onClose}
      size="lg"
      title={
        <InfoLabel info="Haken Sie jede Person ab, deren Rolle, Rechte und MCPs noch passen. Was nicht passt, ändern Sie zuerst im Stadtplan. Gespeichert wird der Stand, den Sie hier sehen.">
          Zugriffe prüfen
        </InfoLabel>
      }
    >
      <Stack>
        {!people && !error && (
          <Center py="lg">
            <Loader />
          </Center>
        )}
        {people && (
          <div className="dt-sec-questions" style={{ borderStyle: "solid" }}>
            {people.map((person) => (
              <PersonRow
                key={person.userId}
                person={person}
                checked={seen[person.userId] === person.hash}
                onCheck={(value) => setSeen((current) => ({ ...current, [person.userId]: value ? person.hash : "" }))}
              />
            ))}
          </div>
        )}
        {error && <Alert color="red">{error}</Alert>}
        <Group justify="space-between">
          <Text size="sm" c="dimmed">
            {people ? `${checked.length} von ${people.length} geprüft` : ""}
          </Text>
          <Group gap="sm">
            <Button variant="subtle" onClick={onClose} disabled={busy}>
              Abbrechen
            </Button>
            <Button onClick={save} loading={busy} disabled={!people || checked.length < people.length}>
              Prüfung speichern
            </Button>
          </Group>
        </Group>
      </Stack>
    </Modal>
  );
}

function PersonRow({ person, checked, onCheck }: { person: AccessReviewPerson; checked: boolean; onCheck: (value: boolean) => void }) {
  return (
    <div className="dt-sec-question">
      <Checkbox checked={checked} onChange={(event) => onCheck(event.currentTarget.checked)} aria-label={`${person.name} geprüft`} mt={2} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <Group gap={8}>
          <Text size="sm" fw={600}>
            {person.name}
          </Text>
          <Text size="xs" c="dimmed">
            {ROLE_LABELS[person.role]} · zuletzt angemeldet {formatRelative(person.lastLoginAt)}
          </Text>
          {person.change && (
            <Badge variant="outline" color={person.change === "same" ? "gray" : "yellow"} size="sm" tt="none" fw={500}>
              {CHANGE_LABELS[person.change]}
            </Badge>
          )}
        </Group>
        {person.sources.map((source) => (
          <Text key={source.sourceId} size="sm">
            {source.name}: {ACCESS_MODE_LABELS[source.mode]}
            <span style={{ color: "var(--dt-muted)" }}>
              {source.read === 0 ? " · keine Rechte" : ` · von ${source.total}: 👁 ${source.read} · ✏️ ${source.write} · ⚡ ${source.execute}`}
            </span>
          </Text>
        ))}
        {person.mcps.map((mcp, index) => (
          <Text key={index} size="sm">
            MCP „{mcp.name}“
            <span style={{ color: "var(--dt-muted)" }}>
              {" "}
              · {mcp.template} · {MCP_STATUS_LABELS[mcp.status]}
            </span>
          </Text>
        ))}
      </div>
      {/* Neuer Tab, damit die Haken hier stehen bleiben. */}
      <Anchor size="xs" href={`/?person=${person.userId}`} target="_blank" aria-label={`Rechte von ${person.name} in neuem Tab ansehen`}>
        Ansehen
      </Anchor>
    </div>
  );
}
