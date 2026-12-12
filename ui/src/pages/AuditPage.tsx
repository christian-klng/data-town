import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Stack, Table, Text, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, formatDateTime, ROLE_LABELS, type AuditEntry, type Role } from "../api";

const ACTION_LABELS: Record<string, string> = {
  "login.success": "Anmeldung",
  "login.failed": "Anmeldung fehlgeschlagen",
  logout: "Abmeldung",
  "setup.code_verified": "Einrichtungscode bestätigt",
  "setup.code_failed": "Falscher Einrichtungscode",
  "setup.idp_configured": "Login-Dienst eingerichtet",
  "setup.completed": "Einrichtung abgeschlossen",
  "user.created": "Nutzer angelegt",
  "user.role_changed": "Rolle geändert",
  "user.activated": "Zugang aktiviert",
  "user.deactivated": "Zugang deaktiviert",
  "idp.updated": "Login-Dienst geändert",
};

const CATEGORY_COLORS: Record<AuditEntry["category"], string> = { login: "blue", admin: "grape", system: "gray" };
const CATEGORY_LABELS: Record<AuditEntry["category"], string> = { login: "Anmeldung", admin: "Admin", system: "System" };

interface ChainCheck {
  ok: boolean;
  checked: number;
  brokenAtId: number | null;
}

const REASONS: Record<string, string> = {
  mfa_required: "zweiter Faktor fehlt",
  inactive: "Zugang deaktiviert",
  idp_error: "Fehler beim Login-Dienst",
  state_invalid: "Anmeldung abgelaufen oder unterbrochen",
  setup_open: "Einrichtung noch offen",
  setup_done: "Einrichtung schon abgeschlossen",
  invalid: "falscher Code",
  locked: "gesperrt nach Fehlversuchen",
};

const IDP_FIELDS: Record<string, string> = {
  displayName: "Anzeigename",
  issuer: "Issuer-Adresse",
  clientId: "Client-ID",
  clientSecret: "Client-Secret",
  scopes: "Scopes",
  requireAdminMfa: "Zweiter Faktor für Admins",
};

/** Details lesbar machen, Rollen und Gründe übersetzen. */
function describe(entry: AuditEntry): string {
  const d = entry.details;
  switch (entry.action) {
    case "user.role_changed":
      return `${String(d.user ?? "")}: ${ROLE_LABELS[d.from as Role] ?? d.from} → ${ROLE_LABELS[d.to as Role] ?? d.to}`;
    case "login.success":
      return `${ROLE_LABELS[d.role as Role] ?? ""}${d.mfa ? ", mit zweitem Faktor" : ""}`;
    case "login.failed":
    case "setup.code_failed":
      return typeof d.reason === "string" ? `Grund: ${REASONS[d.reason] ?? d.reason}` : "";
    case "user.created":
      return `als ${ROLE_LABELS[d.role as Role] ?? String(d.role ?? "")}, beim ersten Login`;
    case "setup.completed":
      return "als erster Admin";
    case "setup.idp_configured":
      return `${String(d.issuer ?? "")}${d.requireAdminMfa ? ", zweiter Faktor für Admins" : ""}`;
    case "idp.updated": {
      const fields = Object.keys(d).map((key) => IDP_FIELDS[key] ?? key);
      return fields.length ? `Geändert: ${fields.join(", ")}` : "keine Änderung";
    }
  }
  if (typeof d.user === "string") return d.user;
  return Object.keys(d).length ? JSON.stringify(d) : "";
}

export function AuditPage() {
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
        const { entries: page } = await api.get<{ entries: AuditEntry[] }>(`/api/audit?${params}`);
        setEntries((current) => (beforeId ? [...current, ...page] : page));
        setHasMore(page.length === 50);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [category],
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
            Protokoll unverändert: {chain.checked} Einträge geprüft.
          </Alert>
        ) : (
          <Alert color="red" title="Protokoll beschädigt">
            Die Prüfkette ist ab Eintrag {chain.brokenAtId} unterbrochen. Einträge wurden verändert oder entfernt.
          </Alert>
        ))}
      {error && <Alert color="red">{error}</Alert>}
      <SegmentedControl
        w="fit-content"
        value={category}
        onChange={setCategory}
        data={[
          { value: "all", label: "Alle" },
          { value: "login", label: "Anmeldungen" },
          { value: "admin", label: "Admin" },
          { value: "system", label: "System" },
        ]}
      />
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
                <Text size="sm">{describe(entry)}</Text>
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
