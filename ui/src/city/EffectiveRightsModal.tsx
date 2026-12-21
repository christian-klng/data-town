import { Alert, Badge, Center, Loader, Modal, Table, Text, Tooltip } from "@mantine/core";
import { IconCheck } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { api, ApiError, type ActionLevel, type EffectiveCell, type EffectiveRights } from "../api";
import { LevelIcon } from "./parts";

/**
 * Ansicht „effektive Rechte“ (KONZEPT.md, Abschnitt 8): pro Objekt 👁 ✏️ ⚡ mit der Ebene, die sperrt, darunter die
 * Werkzeuge, genau so, wie die KI sie sieht. Der Server rechnet mit derselben Funktion wie am MCP-Endpunkt.
 */
export function EffectiveRightsModal({ mcpId, onClose }: { mcpId: string | null; onClose: () => void }) {
  const [data, setData] = useState<EffectiveRights | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    if (!mcpId) return;
    api
      .get<EffectiveRights>(`/api/mcps/${mcpId}/effective`)
      .then(setData)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : String(err)));
  }, [mcpId]);

  return (
    <Modal opened={mcpId !== null} onClose={onClose} title={data ? `Effektive Rechte: ${data.mcp.name}` : "Effektive Rechte"} size="lg" centered>
      {error && <Alert color="red">{error}</Alert>}
      {!data && !error && (
        <Center py="lg">
          <Loader size="sm" />
        </Center>
      )}
      {data && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Text size="sm" c="dimmed">
            Vorlage „{data.mcp.templateLabel}“. Erlaubt ist, was Einstufung, Quelle, Person und Vorlage gemeinsam zulassen.
          </Text>
          {data.inactive && (
            <Alert color="orange" variant="light" p="sm">
              Dieser MCP ist nicht aktiv und lässt sich nicht verbinden.
            </Alert>
          )}
          {data.stop && (
            <Alert color="red" variant="light" p="sm">
              Not-Aus {data.stop.scope === "global" ? "global" : "für diese Person"}: Jeder Aufruf wird abgelehnt.
            </Alert>
          )}
          {data.hiddenPersonalFolders > 0 && (
            <Text size="xs" c="dimmed">
              {data.hiddenPersonalFolders} {data.hiddenPersonalFolders === 1 ? "Ordner" : "Ordner"} im persönlichen Postfach ohne Namen ausgeblendet. Die Namen sehen
              nur Admins.
            </Text>
          )}
          {data.objects.length === 0 ? (
            <Text size="sm" c="dimmed">
              Die Person hat noch kein Recht auf ein Objekt.
            </Text>
          ) : (
            <Table verticalSpacing={6} horizontalSpacing="sm" fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Objekt</Table.Th>
                  {(["read", "draft", "execute"] as const).map((level) => (
                    <Table.Th key={level} style={{ width: 130 }}>
                      <LevelIcon level={level} size={13} />
                    </Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {data.objects.map((entry) => (
                  <Table.Tr key={entry.objectId}>
                    <Table.Td>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <span>{entry.object}</span>
                        <span style={{ color: "var(--dt-muted)", fontSize: 12 }}>{entry.source}</span>
                      </span>
                    </Table.Td>
                    <CellView cell={entry.read} />
                    <CellView cell={entry.draft} />
                    <CellView cell={entry.execute} />
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <div>
            <Text size="sm" fw={500} mb={6}>
              Werkzeuge, wie die KI sie sieht ({data.tools.length})
            </Text>
            {data.tools.length === 0 ? (
              <Text size="sm" c="dimmed">
                Keine.
              </Text>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {data.tools.map((tool) => (
                  <Tooltip key={tool.name} label={`${tool.title} · ${tool.levelLabel}`} withArrow openDelay={200}>
                    <Badge variant="light" color={TOOL_COLORS[tool.level]} leftSection={<LevelIcon level={tool.level} size={11} />} style={{ textTransform: "none" }}>
                      {tool.name}
                    </Badge>
                  </Tooltip>
                ))}
              </div>
            )}
          </div>
          <Text size="xs" c="dimmed">
            Regeln: höchstens {data.rules.maxRecords} Datensätze pro Abfrage, höchstens {data.rules.maxWritesPerHour} Schreibvorgänge pro Stunde
            {data.rules.workingHours.length > 0 ? `, Arbeitszeit ${data.rules.workingHours.join(" und ")}` : ", keine Arbeitszeit"} ({data.rules.timezone})
            {data.rules.allowedNetworks.length > 0 ? `, nur erreichbar aus ${data.rules.allowedNetworks.join(", ")}` : ""}.
          </Text>
          {data.alarms.length > 0 && (
            <Text size="xs" c="dimmed">
              Alarme:{" "}
              {data.alarms
                .map((alarm) => `${alarm.label} ${alarm.enabled ? (alarm.override ? `(${alarm.override})` : "an") : "aus"}`)
                .join(" · ")}
              .
            </Text>
          )}
        </div>
      )}
    </Modal>
  );
}

const TOOL_COLORS: Record<ActionLevel, string> = { read: "gray", draft: "indigo", execute: "orange" };

function CellView({ cell }: { cell: EffectiveCell }) {
  if (cell.allowed) {
    return (
      <Table.Td>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--dt-accent)", fontWeight: 500 }}>
          <IconCheck size={14} stroke={2.4} /> erlaubt
        </span>
      </Table.Td>
    );
  }
  return (
    <Table.Td>
      <Tooltip label={cell.reason ?? "gesperrt"} withArrow openDelay={200}>
        <span style={{ color: cell.blockedBy === "not_aus" ? "var(--mantine-color-red-7)" : "var(--dt-muted)" }}>{cell.blockedByLabel ?? "gesperrt"}</span>
      </Tooltip>
    </Table.Td>
  );
}
