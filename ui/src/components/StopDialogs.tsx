import { Button, Checkbox, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";

/**
 * Not-Aus auslösen (KONZEPT.md, Abschnitt 11): Begründung freiwillig, Standard ist pausieren.
 * „Zusätzlich alle Verbindungen trennen“ gibt es nur, wenn der Geltungsbereich Verbindungen hat (global, Person).
 */
export function StartStopModal({
  opened,
  title,
  description,
  allowRevoke,
  busy,
  onConfirm,
  onClose,
}: {
  opened: boolean;
  title: string;
  description: string;
  allowRevoke: boolean;
  busy: boolean;
  onConfirm: (reason: string, revokeConnections: boolean) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [revoke, setRevoke] = useState(false);
  return (
    <Modal opened={opened} onClose={onClose} title={title} centered>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onConfirm(reason, revoke);
        }}
      >
        <Stack gap="sm">
          <Text size="sm">{description}</Text>
          <Textarea label="Begründung (freiwillig)" value={reason} onChange={(event) => setReason(event.currentTarget.value)} autosize minRows={2} maxLength={500} />
          {allowRevoke && (
            <Checkbox
              label="Zusätzlich alle Verbindungen trennen"
              description="Die KI-Werkzeuge müssen sich danach neu verbinden. Ohne Häkchen bleiben sie verbunden und sind nur pausiert."
              checked={revoke}
              onChange={(event) => setRevoke(event.currentTarget.checked)}
            />
          )}
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" color="red" loading={busy}>
              Stoppen
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** Not-Aus aufheben: jeder Admin, mit Pflicht-Begründung. */
export function EndStopModal({
  opened,
  title,
  busy,
  onConfirm,
  onClose,
}: {
  opened: boolean;
  title: string;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  return (
    <Modal opened={opened} onClose={onClose} title={title} centered>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onConfirm(reason);
        }}
      >
        <Stack gap="sm">
          <Textarea
            label="Begründung"
            description="Pflicht. Steht mit Ihrem Namen im Protokoll."
            value={reason}
            onChange={(event) => setReason(event.currentTarget.value)}
            autosize
            minRows={2}
            maxLength={500}
            required
            data-autofocus
          />
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" loading={busy} disabled={!reason.trim()}>
              Aufheben
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
