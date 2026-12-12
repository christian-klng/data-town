import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Stack, Table, Text, Title } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { api, formatDateTime, ROLE_LABELS, type AuditEntry, type Role } from "../api";

const ACTION_LABELS: Record<string, string> = {
  "login.success": "Anmeldung",
  "login.failed": "Anmeldung fehlgeschlagen",
  logout: "Abmeldung",
  "setup.code_verified": "Einrichtungscode bestätigt",
  "setup.code_failed": "Falscher Einrichtungscode",
  "setup.admin_created": "Erster Admin angelegt",
  "setup.completed": "Einrichtung abgeschlossen",
  "user.created": "Nutzer angelegt",
  "user.invite_renewed": "Neuer Einladungslink",
  "user.reset": "Konto zurückgesetzt",
  "user.role_changed": "Rolle geändert",
  "user.activated": "Zugang aktiviert",
  "user.deactivated": "Zugang deaktiviert",
  "account.password_set": "Passwort festgelegt",
  "account.password_changed": "Passwort geändert",
  "account.totp_enabled": "Zweiter Faktor eingerichtet",
  "account.totp_disabled": "Zweiter Faktor abgeschaltet",
  "account.recovery_codes_renewed": "Neue Wiederherstellungscodes",
};

const CATEGORY_COLORS: Record<AuditEntry["category"], string> = { login: "blue", admin: "grape", system: "gray" };
const CATEGORY_LABELS: Record<AuditEntry["category"], string> = { login: "Anmeldung", admin: "Admin", system: "System" };

interface ChainCheck {
  ok: boolean;
  checked: number;
  brokenAtId: number | null;
}

const REASONS: Record<string, string> = {
  invalid: "E-Mail oder Passwort falsch",
  second_factor: "falscher Code (zweiter Faktor)",
  locked: "gesperrt nach Fehlversuchen",
  inactive: "Zugang deaktiviert",
  completed: "Einrichtung schon abgeschlossen",
};

/** Details lesbar machen, Rollen und Gründe übersetzen. */
function describe(entry: AuditEntry): string {
  const d = entry.details;
  const role = (value: unknown) => ROLE_LABELS[value as Role] ?? String(value ?? "");
  switch (entry.action) {
    case "user.role_changed":
      return `${String(d.user ?? "")}: ${role(d.from)} → ${role(d.to)}`;
    case "user.created":
      return `${String(d.user ?? "")} (${String(d.email ?? "")}) als ${role(d.role)}`;
    case "login.success":
      return `${role(d.role)}${d.mfa ? ", mit zweitem Faktor" : ""}${d.recoveryCode ? ", mit Wiederherstellungscode" : ""}`;
    case "login.failed":
    case "setup.code_failed": {
      const reason = typeof d.reason === "string" ? `Grund: ${REASONS[d.reason] ?? d.reason}` : "";
      return typeof d.email === "string" ? `${reason} (${d.email})` : reason;
    }
    case "setup.admin_created":
      return `${String(d.user ?? "")} (${String(d.email ?? "")})`;
    case "setup.completed":
      return "erster Admin mit zweitem Faktor";
    case "account.password_set":
      return typeof d.via === "string" ? `über ${d.via}` : "";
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
