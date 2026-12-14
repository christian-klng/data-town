import { Button, Menu, Text } from "@mantine/core";
import { IconDownload } from "@tabler/icons-react";
import { download } from "../api";

/**
 * Export des Protokolls (KONZEPT.md, Abschnitt 10, „Export“): CSV zum Lesen in Excel oder JSON mit Prüfwerten.
 * Übernimmt die aktuellen Filter. Jeder Export steht im Protokoll.
 */
export function ExportMenu({ path, params }: { path: string; params: Record<string, string> }) {
  const url = (format: "csv" | "json") => `${path}?${new URLSearchParams({ ...params, format })}`;
  return (
    <Menu position="bottom-end" shadow="md" width={300}>
      <Menu.Target>
        <Button variant="default" size="xs" leftSection={<IconDownload size={14} />}>
          Exportieren
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={() => download(url("csv"))}>
          CSV für Excel
          <Text size="xs" c="dimmed">
            Lesbare Texte, Semikolon, mit den aktuellen Filtern
          </Text>
        </Menu.Item>
        <Menu.Item onClick={() => download(url("json"))}>
          JSON mit Prüfwerten
          <Text size="xs" c="dimmed">
            Prüfkette lässt sich außerhalb der App nachrechnen
          </Text>
        </Menu.Item>
        <Menu.Divider />
        <Text size="xs" c="dimmed" px="sm" pb={6}>
          Der Export steht im Protokoll. Für heruntergeladene Dateien gilt die Löschfrist nicht, dafür ist das Unternehmen verantwortlich.
        </Text>
      </Menu.Dropdown>
    </Menu>
  );
}
