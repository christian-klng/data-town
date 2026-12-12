import { Alert, Badge, Group, Loader, Select, Stack, Switch, Table, Text, Title, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useState } from "react";
import { api, displayName, formatDateTime, ROLE_LABELS, type Me, type Role, type User } from "../api";

export function UsersPage({ me }: { me: Me }) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setUsers((await api.get<{ users: User[] }>("/api/admin/users")).users);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const update = async (user: User, change: { role?: Role; active?: boolean }) => {
    try {
      await api.patch(`/api/admin/users/${user.id}`, change);
      notifications.show({ color: "green", message: `${displayName(user)}: gespeichert` });
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof Error ? err.message : String(err) });
    }
    await load();
  };

  return (
    <Stack>
      <Title order={2}>Nutzer</Title>
      <Text size="sm" c="dimmed">
        Nutzer werden bei ihrer ersten Anmeldung über den Login-Dienst angelegt, zunächst als Mitarbeiter. Ändert sich
        Rolle oder Zugang, wird die Person sofort abgemeldet.
      </Text>
      {error && <Alert color="red">{error}</Alert>}
      {!users ? (
        <Loader />
      ) : (
        <Table striped highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>E-Mail</Table.Th>
              <Table.Th>Rolle</Table.Th>
              <Table.Th>Zugang</Table.Th>
              <Table.Th>Letzte Anmeldung</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {users.map((user) => {
              const self = user.id === me.user.id;
              return (
                <Table.Tr key={user.id}>
                  <Table.Td>
                    <Group gap="xs">
                      {displayName(user)}
                      {self && <Badge size="xs" variant="light">Sie</Badge>}
                    </Group>
                  </Table.Td>
                  <Table.Td>{user.email ?? "–"}</Table.Td>
                  <Table.Td>
                    <Tooltip label="Die eigene Rolle ändert ein anderer Admin." disabled={!self}>
                      <Select
                        size="xs"
                        w={150}
                        disabled={self}
                        allowDeselect={false}
                        value={user.role}
                        data={(Object.keys(ROLE_LABELS) as Role[]).map((role) => ({ value: role, label: ROLE_LABELS[role] }))}
                        onChange={(value) => value && value !== user.role && void update(user, { role: value as Role })}
                      />
                    </Tooltip>
                  </Table.Td>
                  <Table.Td>
                    <Switch
                      disabled={self}
                      checked={user.active}
                      label={user.active ? "aktiv" : "deaktiviert"}
                      onChange={(e) => void update(user, { active: e.currentTarget.checked })}
                    />
                  </Table.Td>
                  <Table.Td>{formatDateTime(user.lastLoginAt)}</Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}
