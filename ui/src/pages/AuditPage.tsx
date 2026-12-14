import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Stack, Table, Text, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, formatDateTime, type AuditEntry, type ChainCheck } from "../api";
import { ExportMenu } from "../components/ExportMenu";
import { ACTION_LABELS, CATEGORY_LABELS, describeAudit } from "../../../src/shared/audit-text";

const CATEGORY_COLORS: Record<AuditEntry["category"], string> = { login: "blue", admin: "grape", mcp: "brand", system: "gray" };


import { navigate, useLocation } from "../router";

export function AuditPage() {
  const { search } = useLocation();
  const subject = search.get("betroffen");
  const from = search.get("von");
  const to = search.get("bis");
  const label = search.get("titel");
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [category, setCategory] = useState("all");
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [chain, setChain] = useState<ChainCheck | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (beforeId?: number) => {
      setLoading(true);
      try {
        const params = new URLSearchParams({ limit: "50" });
        if (beforeId) params.set("beforeId", String(beforeId));
        if (category !== "all") params.set("category", category);
        if (subject) params.set("subject", subject);
        if (from) params.set("from", from);
        if (to) params.set("to", to);
        const { entries: page } = await api.get<{ entries: AuditEntry[] }>(`/api/audit?${params}`);
        setEntries((current) => (beforeId ? [...current, ...page] : page));
        setHasMore(page.length === 50);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [category, subject, from, to],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.get<ChainCheck>("/api/audit/verify").then(setChain).catch(() => setChain(null));
  }, []);

  return (
    <Stack>
      <Title order={2}>Protokoll</Title>
      <Text size="sm" c="dimmed">
        Alle Anmeldungen und Änderungen durch Admins. Einträge lassen sich nicht ändern oder löschen.
      </Text>
      {chain &&
        (chain.ok ? (
          <Alert color="green" variant="light">
            Protokoll unverändert: {chain.checked} Einträge geprüft
            {chain.since ? `, ab ${formatDateTime(chain.since)}. Davor nach Löschfrist gelöscht (bis ${chain.deletedThrough}).` : "."}
          </Alert>
        ) : (
          <Alert color="red" title="Protokoll beschädigt">
            Die Prüfkette ist ab Eintrag {chain.brokenAtId} unterbrochen. Einträge wurden verändert oder entfernt.
          </Alert>
        ))}
      {error && <Alert color="red">{error}</Alert>}
      {(subject || from) && (
        <Alert variant="light" color="brand" p="xs">
          <Group gap="sm">
            <Text size="sm">
              Gefiltert{label ? ` auf ${label}` : ""}
              {from ? `, ${formatDateTime(from)} bis ${formatDateTime(to)}` : ""}.
            </Text>
            <Button size="compact-xs" variant="subtle" onClick={() => navigate("/protokoll")}>
              Filter aufheben
            </Button>
          </Group>
        </Alert>
      )}
      <Group justify="space-between">
      <SegmentedControl
        w="fit-content"
        value={category}
        onChange={setCategory}
        data={[
          { value: "all", label: "Alle" },
          { value: "login", label: "Anmeldungen" },
          { value: "admin", label: "Admin" },
          { value: "mcp", label: "MCP" },
          { value: "system", label: "System" },
        ]}
      />
        <ExportMenu
          path="/api/audit/export"
          params={{ ...(category !== "all" ? { category } : {}), ...(subject ? { subject } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) }}
        />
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
          {entries.map((entry) => (
            <Table.Tr key={entry.id}>
              <Table.Td style={{ whiteSpace: "nowrap" }}>{formatDateTime(entry.at)}</Table.Td>
              <Table.Td miw={120}>
                <Badge size="sm" variant="light" color={CATEGORY_COLORS[entry.category]} style={{ overflow: "visible" }}>
                  {CATEGORY_LABELS[entry.category]}
                </Badge>
              </Table.Td>
              <Table.Td>{ACTION_LABELS[entry.action] ?? <Code>{entry.action}</Code>}</Table.Td>
              <Table.Td>{entry.actorLabel}</Table.Td>
              <Table.Td>
                <Text size="sm">{describeAudit(entry)}</Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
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
