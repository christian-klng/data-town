import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Select, Stack, Table, Text, TextInput } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { ACTION_LABELS, CATEGORY_LABELS, describeAudit } from "../../../src/shared/audit-text";
import { api, ApiError, formatDateTime, type AuditEntry, type Me } from "../api";
import { ExportMenu } from "../components/ExportMenu";
import { navigate, useLocation } from "../router";

/**
 * „Mein Protokoll“ (KONZEPT.md, Abschnitt 10): alles, was über die Person gespeichert ist. Eigene Anmeldungen,
 * Verbindungen und jeder Aufruf ihrer MCPs vollständig, Änderungen an ihrem Konto und ihren Rechten mit dem Namen
 * des Admins, Alarme und Sperren. Transparenz und Auskunft nach Art. 15 DSGVO, Export als CSV oder JSON.
 */

const CATEGORY_COLORS: Record<AuditEntry["category"], string> = { login: "blue", admin: "grape", mcp: "brand", system: "gray" };

interface MyAudit {
  entries: AuditEntry[];
  retentionDays: number;
  mcps: { id: string; name: string }[];
}

/** Parameter und Ergebnis eines eigenen MCP-Aufrufs. */
function callDetails(entry: AuditEntry): string | null {
  if (entry.action !== "mcp.tool_call") return null;
  const d = entry.details;
  const parts: string[] = [];
  if (d.params && typeof d.params === "object" && Object.keys(d.params).length) parts.push(`Parameter ${JSON.stringify(d.params)}`);
  if (typeof d.results === "number") parts.push(`${d.results} ${d.results === 1 ? "Ergebnis" : "Ergebnisse"}${typeof d.total === "number" ? ` von ${d.total}` : ""}`);
  return parts.length ? parts.join(" · ") : null;
}

export function MyAuditPage({ me }: { me: Me }) {
  const { search } = useLocation();
  const mcp = search.get("mcp") ?? "";
  const [kind, setKind] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [data, setData] = useState<MyAudit | null>(null);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const params = useCallback(
    (extra: Record<string, string> = {}) => {
      const result: Record<string, string> = { ...extra };
      if (kind !== "all") result.kind = kind;
      if (mcp) result.mcp = mcp;
      // Datumsfelder in Ortszeit: Beginn bzw. Ende des Tages.
      if (from) result.from = new Date(`${from}T00:00:00`).toISOString();
      if (to) result.to = new Date(`${to}T23:59:59.999`).toISOString();
      return result;
    },
    [kind, mcp, from, to],
  );

  const load = useCallback(
    async (beforeId?: number) => {
      setLoading(true);
      try {
        const result = await api.get<MyAudit>(`/api/my/audit?${new URLSearchParams(params({ limit: "50", ...(beforeId ? { beforeId: String(beforeId) } : {}) }))}`);
        setData(result);
        setEntries((current) => (beforeId ? [...current, ...result.entries] : result.entries));
        setHasMore(result.entries.length === 50);
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [params],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const mcpName = data?.mcps.find((item) => item.id === mcp)?.name;

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Alles, was Data Town über Sie protokolliert: Ihre Anmeldungen, die Verbindungen und jeden Aufruf Ihrer MCPs mit Parametern, Änderungen an Ihrem Konto
        und Ihren Rechten (mit dem Namen des Admins), Alarme und Sperren. Inhalte aus den Quellen stehen nie im Protokoll.
        {data ? ` Einträge werden nach ${data.retentionDays} Tagen gelöscht (monatsweise).` : ""}
        {me.user.role !== "mitarbeiter" ? " Das vollständige Protokoll steht unter „Protokoll“." : ""}
      </Text>
      {error && <Alert color="red">{error}</Alert>}
      {mcp && (
        <Alert variant="light" color="brand" p="xs">
          <Group gap="sm">
            <Text size="sm">Gefiltert auf den MCP „{mcpName ?? "…"}“.</Text>
            <Button size="compact-xs" variant="subtle" onClick={() => navigate("/mein-protokoll")}>
              Filter aufheben
            </Button>
          </Group>
        </Alert>
      )}
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Group gap="sm">
          <SegmentedControl
            value={kind}
            onChange={setKind}
            data={[
              { value: "all", label: "Alle" },
              { value: "login", label: "Anmeldungen" },
              { value: "mcp", label: "MCP-Aufrufe" },
              { value: "changes", label: "Änderungen" },
            ]}
          />
          {data && data.mcps.length > 0 && (
            <Select
              aria-label="MCP"
              placeholder="Alle MCPs"
              data={data.mcps.map((item) => ({ value: item.id, label: item.name }))}
              value={mcp || null}
              onChange={(value) => navigate(value ? `/mein-protokoll?mcp=${value}` : "/mein-protokoll")}
              clearable
              w={200}
              size="sm"
            />
          )}
          <TextInput
            type="date"
            aria-label="Von"
            leftSection={<Text size="xs" c="dimmed">Von</Text>}
            leftSectionWidth={38}
            size="sm"
            value={from}
            onChange={(event) => setFrom(event.currentTarget.value)}
            w={170}
          />
          <TextInput
            type="date"
            aria-label="Bis"
            leftSection={<Text size="xs" c="dimmed">Bis</Text>}
            leftSectionWidth={38}
            size="sm"
            value={to}
            onChange={(event) => setTo(event.currentTarget.value)}
            w={170}
          />
        </Group>
        <div style={{ flexShrink: 0 }}>
          <ExportMenu path="/api/my/audit/export" params={params()} />
        </div>
      </Group>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Zeit</Table.Th>
            <Table.Th>Art</Table.Th>
            <Table.Th>Ereignis</Table.Th>
            <Table.Th>Wer</Table.Th>
            <Table.Th>Details</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {entries.map((entry) => {
            const extra = callDetails(entry);
            return (
              <Table.Tr key={entry.id}>
                <Table.Td style={{ whiteSpace: "nowrap" }}>{formatDateTime(entry.at)}</Table.Td>
                <Table.Td miw={110}>
                  <Badge size="sm" variant="light" color={CATEGORY_COLORS[entry.category]} style={{ overflow: "visible" }}>
                    {CATEGORY_LABELS[entry.category]}
                  </Badge>
                </Table.Td>
                <Table.Td>{ACTION_LABELS[entry.action] ?? <Code>{entry.action}</Code>}</Table.Td>
                <Table.Td>{entry.actorUserId === me.user.id ? "Sie" : entry.actorLabel}</Table.Td>
                <Table.Td>
                  <Text size="sm">{describeAudit(entry)}</Text>
                  {extra && (
                    <Text size="xs" c="dimmed" style={{ wordBreak: "break-all" }}>
                      {extra}
                    </Text>
                  )}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      {!loading && entries.length === 0 && (
        <Text size="sm" c="dimmed">
          Keine Einträge.
        </Text>
      )}
      <Group>
        {loading && <Loader size="sm" />}
        {!loading && hasMore && entries.length > 0 && (
          <Button variant="light" onClick={() => void load(entries[entries.length - 1]?.id)}>
            Ältere Einträge laden
          </Button>
        )}
      </Group>
    </Stack>
  );
}
