import { Alert, Button, Checkbox, CopyButton, Group, SimpleGrid, Stack, Text } from "@mantine/core";
import { useState } from "react";

/** Zeigt neue Wiederherstellungscodes einmalig an. Weiter geht es erst, wenn sie gesichert sind. */
export function RecoveryCodes({
  codes,
  onDone,
  doneLabel = "Weiter",
}: {
  codes: string[];
  onDone: () => void;
  doneLabel?: string;
}) {
  const [saved, setSaved] = useState(false);
  return (
    <Stack>
      <Alert color="yellow" title="Wiederherstellungscodes sichern">
        Mit diesen Codes kommen Sie hinein, falls Ihr Handy verloren geht. Jeder Code gilt einmal. Drucken Sie sie aus
        oder speichern Sie sie in einem Passwortmanager. Sie werden nur jetzt angezeigt.
      </Alert>
      <SimpleGrid cols={2} spacing="xs" maw={320}>
        {codes.map((code) => (
          <Text key={code} ff="monospace" size="md">
            {code}
          </Text>
        ))}
      </SimpleGrid>
      <Group>
        <CopyButton value={codes.join("\n")}>
          {({ copied, copy }) => (
            <Button variant="light" onClick={copy}>
              {copied ? "Kopiert" : "Alle kopieren"}
            </Button>
          )}
        </CopyButton>
        <Button variant="light" onClick={() => window.print()}>
          Drucken
        </Button>
      </Group>
      <Checkbox
        label="Ich habe die Codes sicher aufbewahrt."
        checked={saved}
        onChange={(e) => setSaved(e.currentTarget.checked)}
      />
      <Group>
        <Button disabled={!saved} onClick={onDone}>
          {doneLabel}
        </Button>
      </Group>
    </Stack>
  );
}
