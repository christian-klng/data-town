import { Alert, Badge, Button, Center, Group, Loader, Stack, Table, Text } from "@mantine/core";
import { IconPrinter } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { ACCESS_MODE_LABELS, type AccessMode } from "../../../src/shared/access";
import { ACTION_LABELS, describeAudit } from "../../../src/shared/audit-text";
import { api, ApiError, CLASSIFICATION_LABELS, CLASSIFICATIONS, formatDateTime, type AuditEntry, type ChainCheck, type Retention } from "../api";

/**
 * Prüfbericht (KONZEPT.md, Abschnitt 10, „Prüfer-Ansicht“): Gesamtsicht für Betriebsrat und DSB, nur lesend und
 * druckbar (Browser → PDF), z.B. als Anlage zur Betriebsvereinbarung oder zum Verarbeitungsverzeichnis.
 */

interface Report {
  generatedAt: string;
  version: string;
  chain: ChainCheck;
  retention: Retention;
  sources: {
    id: string;
    name: string;
    kind: string;
    responsible: string | null;
    access: string;
    accessWithoutSecondPerson: boolean;
    pendingAccess: string | null;
    health: string | null;
    stopped: boolean;
    counts: Record<string, number>;
    missing: number;
    personalMailboxes: number;
  }[];
  rights: {
    userId: string;
    name: string;
    role: string;
    active: boolean;
    sources: { sourceId: string; mode: AccessMode; total: number; read: number; write: number; execute: number }[];
  }[];
  mcps: {
    id: string;
    person: string;
    name: string;
    template: string;
    status: string;
    approvedBy: string | null;
    withoutSecondPerson: boolean;
    autoDisabledRule: string | null;
  }[];
  rules: {
    blocking: { label: string; value: string }[];
    alarms: { label: string; enabled: boolean; condition: string; actions: string }[];
    overrides: { person: string; mcp: string; text: string }[];
  };
  events: AuditEntry[];
}

const HEALTH: Record<string, string> = { green: "🟢 Grün", yellow: "🟡 Gelb", red: "🔴 Rot", unknown: "– offen" };
const CLASS_ICONS: Record<string, string> = { unclassified: "⬜", public: "🟢", internal: "⚪", personal: "🟡", blocked: "🔴" };
const ROLES: Record<string, string> = { admin: "Admin", pruefer: "Prüfer", mitarbeiter: "Mitarbeiter" };

function Section({ n, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section>
      <h2>
        {n}. {title}
      </h2>
      {hint && (
        <Text size="sm" c="dimmed" mb="sm">
          {hint}
        </Text>
      )}
      {children}
    </section>
  );
}

function share(read: number, total: number): string {
  return total === 0 ? "–" : `${read} von ${total}`;
}

export function ReportPage() {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<Report>("/api/report")
      .then(setReport)
      .catch((err: unknown) => setError(err instanceof ApiError ? err.message : String(err)));
  }, []);

  if (error) return <Alert color="red">{error}</Alert>;
  if (!report) {
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  }
  const { chain, retention } = report;

  return (
    <Stack gap="xl" className="dt-report">
      <Group justify="space-between" align="flex-start">
        <Text size="sm" c="dimmed" maw={720}>
          Gesamtsicht für Betriebsrat und Datenschutz: Quellen, Einstufung, Rechte, MCPs, Regeln und besondere Vorgänge. Nur lesend. Zum Ablegen über
          „Drucken“ als PDF speichern. Ordner in Postfächern von Personen stehen hier nicht mit Namen.
        </Text>
        <Button className="dt-no-print" variant="default" leftSection={<IconPrinter size={15} />} onClick={() => window.print()}>
          Drucken
        </Button>
      </Group>

      <Section n={1} title="Stand">
        <Table verticalSpacing={4} fz="sm" maw={720}>
          <Table.Tbody>
            <Table.Tr>
              <Table.Td w={220}>Erstellt</Table.Td>
              <Table.Td>{formatDateTime(report.generatedAt)}</Table.Td>
            </Table.Tr>
            <Table.Tr>
              <Table.Td>Version</Table.Td>
              <Table.Td>{report.version}</Table.Td>
            </Table.Tr>
            <Table.Tr>
              <Table.Td>Prüfkette des Protokolls</Table.Td>
              <Table.Td>
                {chain.ok ? (
                  <>
                    in Ordnung, {chain.checked} Einträge geprüft
                    {chain.since ? ` ab ${formatDateTime(chain.since)}, davor nach Löschfrist gelöscht (bis ${chain.deletedThrough})` : ""}
                  </>
                ) : (
                  <Text c="red" size="sm" fw={600}>
                    unterbrochen ab Eintrag {chain.brokenAtId}
                  </Text>
                )}
              </Table.Td>
            </Table.Tr>
            <Table.Tr>
              <Table.Td>Löschfrist</Table.Td>
              <Table.Td>
                {retention.days} Tage, monatsweise (ein Eintrag bleibt höchstens etwa einen Monat länger)
                {retention.withoutReviewer ? " · ohne Prüfer festgelegt" : ""}
                {retention.pending ? ` · Vorschlag ${retention.pending.days} Tage wartet auf Zustimmung` : ""}
              </Table.Td>
            </Table.Tr>
            <Table.Tr>
              <Table.Td>Ältester Eintrag</Table.Td>
              <Table.Td>{formatDateTime(retention.oldestEntryAt)}</Table.Td>
            </Table.Tr>
          </Table.Tbody>
        </Table>
      </Section>

      <Section n={2} title="Quellen" hint="Global: was die KI in der Quelle höchstens darf. Dazu die Ampel der Verbindung und der Not-Aus.">
        <Table verticalSpacing={4} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Quelle</Table.Th>
              <Table.Th>Art</Table.Th>
              <Table.Th>Zuständig</Table.Th>
              <Table.Th>Global</Table.Th>
              <Table.Th>Ampel</Table.Th>
              <Table.Th>Not-Aus</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {report.sources.map((source) => (
              <Table.Tr key={source.id}>
                <Table.Td>{source.name}</Table.Td>
                <Table.Td>{source.kind}</Table.Td>
                <Table.Td>{source.responsible ?? "–"}</Table.Td>
                <Table.Td>
                  {source.access}
                  {source.accessWithoutSecondPerson && (
                    <Badge ml={6} size="xs" color="yellow" variant="light">
                      ohne zweite Person
                    </Badge>
                  )}
                  {source.pendingAccess && <Text size="xs" c="dimmed">wartet: {source.pendingAccess}</Text>}
                </Table.Td>
                <Table.Td>{HEALTH[source.health ?? "unknown"] ?? source.health}</Table.Td>
                <Table.Td>{source.stopped ? "gestoppt" : "–"}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {report.sources.length === 0 && <Text size="sm" c="dimmed">Keine Quellen angebunden.</Text>}
      </Section>

      <Section n={3} title="Einstufung" hint="Anzahl der Objekte pro Stufe. ⬜ ist noch nicht eingestuft und für die KI gesperrt, 🔴 ist für die KI unsichtbar.">
        <Table verticalSpacing={4} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Quelle</Table.Th>
              {CLASSIFICATIONS.map((value) => (
                <Table.Th key={value}>
                  {CLASS_ICONS[value]} {CLASSIFICATION_LABELS[value]}
                </Table.Th>
              ))}
              <Table.Th>verschwunden</Table.Th>
              <Table.Th>Postfächer von Personen</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {report.sources.map((source) => (
              <Table.Tr key={source.id}>
                <Table.Td>{source.name}</Table.Td>
                {CLASSIFICATIONS.map((value) => (
                  <Table.Td key={value}>{source.counts[value] ?? 0}</Table.Td>
                ))}
                <Table.Td>{source.missing}</Table.Td>
                <Table.Td>{source.personalMailboxes || "–"}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Section>

      <Section
        n={4}
        title="Rechte"
        hint="Pro Person und Quelle: auf wie vielen vergebbaren Objekten die Person lesen (👁), schreiben (✏️) und ausführen (⚡) darf. Vergebbar sind eingestufte Objekte."
      >
        <Table verticalSpacing={4} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Person</Table.Th>
              {report.sources.map((source) => (
                <Table.Th key={source.id}>{source.name}</Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {report.rights.map((person) => (
              <Table.Tr key={person.userId} style={person.active ? undefined : { opacity: 0.55 }}>
                <Table.Td>
                  {person.name}
                  <Text size="xs" c="dimmed">
                    {ROLES[person.role] ?? person.role}
                    {person.active ? "" : ", deaktiviert"}
                  </Text>
                </Table.Td>
                {person.sources.map((cell) => (
                  <Table.Td key={cell.sourceId} style={{ whiteSpace: "nowrap" }}>
                    <Text size="xs" c="dimmed">
                      {ACCESS_MODE_LABELS[cell.mode]}
                    </Text>
                    {cell.mode === "none" ? null : cell.read === 0 ? (
                      <Text size="sm" c="dimmed">
                        –
                      </Text>
                    ) : (
                      <>
                        👁 {share(cell.read, cell.total)}
                        {cell.write > 0 && <div>✏️ {share(cell.write, cell.total)}</div>}
                        {cell.execute > 0 && <div>⚡ {share(cell.execute, cell.total)}</div>}
                      </>
                    )}
                  </Table.Td>
                ))}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Section>

      <Section n={5} title="MCPs" hint="Persönliche Zugänge der KI-Clients. Die Vorlage regelt, welche Aktionen ein MCP innerhalb der Rechte der Person nutzt.">
        <Table verticalSpacing={4} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Person</Table.Th>
              <Table.Th>MCP</Table.Th>
              <Table.Th>Vorlage</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Freigegeben von</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {report.mcps.map((mcp) => (
              <Table.Tr key={mcp.id}>
                <Table.Td>{mcp.person}</Table.Td>
                <Table.Td>{mcp.name}</Table.Td>
                <Table.Td>{mcp.template}</Table.Td>
                <Table.Td>
                  {mcp.status}
                  {mcp.autoDisabledRule ? ` (Regel ${mcp.autoDisabledRule})` : ""}
                </Table.Td>
                <Table.Td>
                  {mcp.approvedBy ?? "–"}
                  {mcp.withoutSecondPerson && (
                    <Badge ml={6} size="xs" color="yellow" variant="light">
                      ohne zweite Person
                    </Badge>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {report.mcps.length === 0 && <Text size="sm" c="dimmed">Keine MCPs.</Text>}
      </Section>

      <Section n={6} title="Regeln" hint="Sperrregeln wirken vor dem Aufruf, Alarmregeln danach. Abweichungen pro MCP stehen darunter.">
        <Stack gap="md">
          <Table verticalSpacing={4} fz="sm" maw={820}>
            <Table.Tbody>
              {report.rules.blocking.map((rule) => (
                <Table.Tr key={rule.label}>
                  <Table.Td w={320}>{rule.label}</Table.Td>
                  <Table.Td>{rule.value}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Table verticalSpacing={4} fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Alarmregel</Table.Th>
                <Table.Th>An</Table.Th>
                <Table.Th>Löst aus, wenn</Table.Th>
                <Table.Th>Aktionen</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {report.rules.alarms.map((rule) => (
                <Table.Tr key={rule.label}>
                  <Table.Td>{rule.label}</Table.Td>
                  <Table.Td>{rule.enabled ? "an" : "aus"}</Table.Td>
                  <Table.Td>{rule.condition}</Table.Td>
                  <Table.Td>{rule.actions}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {report.rules.overrides.length > 0 ? (
            <Table verticalSpacing={4} fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Person</Table.Th>
                  <Table.Th>MCP</Table.Th>
                  <Table.Th>Abweichung</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {report.rules.overrides.map((override) => (
                  <Table.Tr key={`${override.person}-${override.mcp}`}>
                    <Table.Td>{override.person}</Table.Td>
                    <Table.Td>{override.mcp}</Table.Td>
                    <Table.Td>{override.text}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          ) : (
            <Text size="sm" c="dimmed">
              Keine Abweichungen pro MCP.
            </Text>
          )}
        </Stack>
      </Section>

      <Section
        n={7}
        title="Besondere Vorgänge"
        hint="Im Zeitraum der Löschfrist: Freigaben und Rechte ohne zweite Person, Freischaltungen von ⚡, Not-Aus, automatische Sperren und Änderungen der Löschfrist."
      >
        {report.events.length === 0 ? (
          <Text size="sm" c="dimmed">
            Keine.
          </Text>
        ) : (
          <Table verticalSpacing={4} fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Zeit</Table.Th>
                <Table.Th>Ereignis</Table.Th>
                <Table.Th>Wer</Table.Th>
                <Table.Th>Details</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {report.events.map((entry) => (
                <Table.Tr key={entry.id}>
                  <Table.Td style={{ whiteSpace: "nowrap" }}>{formatDateTime(entry.at)}</Table.Td>
                  <Table.Td>{ACTION_LABELS[entry.action] ?? entry.action}</Table.Td>
                  <Table.Td>{entry.actorLabel}</Table.Td>
                  <Table.Td>{describeAudit(entry)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>
    </Stack>
  );
}
