import { Alert, Badge, Loader, Table, Text, TextInput } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { formatRelative, personGrants } from "../api";
import { navigate } from "../router";
import { useCity } from "../shell";

/** Alle Personen mit ihren Rechten und MCPs. Ein Klick öffnet die Person in der Stadt. */
export function ResidentsPage() {
  const { city, error } = useCity();
  const [query, setQuery] = useState("");

  const rows = useMemo(() => {
    if (!city) return [];
    const releasable = new Map<string, boolean>();
    for (const source of city.sources) for (const object of source.objects) releasable.set(object.id, object.canRead);
    const needle = query.trim().toLowerCase();
    return city.residents
      .filter((resident) => !needle || `${resident.name} ${resident.email}`.toLowerCase().includes(needle))
      .map((resident) => {
        const own = [...personGrants(city, resident.id).values()].filter((grant) => grant.read);
        const lastUsed = resident.mcps
          .flatMap((mcp) => mcp.connectionList.map((c) => c.lastUsedAt ?? c.createdAt))
          .sort()
          .at(-1);
        return {
          resident,
          objects: own.filter((grant) => releasable.get(grant.objectId)).length,
          connections: resident.mcps.reduce((sum, mcp) => sum + (mcp.status === "active" ? mcp.connectionList.length : 0), 0),
          pending: resident.mcps.filter((mcp) => mcp.status === "pending").length,
          lastUsed,
        };
      });
  }, [city, query]);

  if (error && !city) return <Alert color="red">{error}</Alert>;
  if (!city) return <Loader />;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {city.residents.length > 10 && (
        <TextInput placeholder="Suchen" leftSection={<IconSearch size={14} />} value={query} onChange={(event) => setQuery(event.currentTarget.value)} w={260} aria-label="Bewohner suchen" />
      )}
      <Table highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Name</Table.Th>
            <Table.Th>Rolle</Table.Th>
            <Table.Th>Objekte mit Leserecht</Table.Th>
            <Table.Th>MCPs</Table.Th>
            <Table.Th>Verbindungen</Table.Th>
            <Table.Th>Zuletzt genutzt</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map(({ resident, objects, connections, pending, lastUsed }) => (
            <Table.Tr
              key={resident.id}
              style={{ cursor: "pointer", opacity: resident.active ? 1 : 0.55 }}
              tabIndex={0}
              onClick={() => navigate(`/?person=${resident.id}`)}
              onKeyDown={(event) => event.key === "Enter" && navigate(`/?person=${resident.id}`)}
            >
              <Table.Td>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                  <span className="dt-avatar" aria-hidden="true">
                    {resident.initials}
                  </span>
                  <span>
                    <Text fw={500}>{resident.name}</Text>
                    <Text size="sm" c="dimmed">
                      {resident.email}
                    </Text>
                  </span>
                </span>
              </Table.Td>
              <Table.Td>
                {resident.roleLabel}
                {!resident.active && (
                  <Badge ml={6} size="sm" variant="light" color="gray">
                    deaktiviert
                  </Badge>
                )}
              </Table.Td>
              <Table.Td>{objects}</Table.Td>
              <Table.Td>
                {resident.mcps.length}
                {pending > 0 && (
                  <Badge ml={6} size="sm" variant="light" color="orange">
                    {pending} wartet
                  </Badge>
                )}
              </Table.Td>
              <Table.Td>{connections}</Table.Td>
              <Table.Td c="dimmed">{lastUsed ? formatRelative(lastUsed) : "–"}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </div>
  );
}
