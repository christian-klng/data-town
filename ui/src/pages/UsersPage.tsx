import {
  Alert,
  Badge,
  Button,
  Code,
  CopyButton,
  Group,
  Loader,
  Modal,
  Select,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconUserPlus } from "@tabler/icons-react";
import { useCallback, useEffect, useState } from "react";
import { api, displayName, formatDateTime, ROLE_LABELS, type Me, type NotificationSettings, type Role, type User } from "../api";

const ROLE_OPTIONS = (Object.keys(ROLE_LABELS) as Role[]).map((role) => ({ value: role, label: ROLE_LABELS[role] }));

interface LinkResult {
  link: string;
  linkDays: number;
  title: string;
  name: string;
  userId: string;
  email: string;
}

export function UsersPage({ me }: { me: Me }) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmReset, setConfirmReset] = useState<User | null>(null);
  const [linkResult, setLinkResult] = useState<LinkResult | null>(null);
  const [mailReady, setMailReady] = useState(false);
  const [mailing, setMailing] = useState(false);
  const [mailedTo, setMailedTo] = useState<string | null>(null);

  useEffect(() => {
    void api
      .get<{ notifications: NotificationSettings }>("/api/admin/notifications")
      .then((result) => setMailReady(result.notifications.email.configured))
      .catch(() => setMailReady(false));
  }, []);

  const sendLink = async (result: LinkResult) => {
    setMailing(true);
    try {
      const sent = await api.post<{ to: string }>(`/api/admin/users/${result.userId}/send-link`, { link: result.link });
      setMailedTo(sent.to);
      notifications.show({ color: "brand", message: `Link geht per E-Mail an ${sent.to}.` });
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMailing(false);
    }
  };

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

  const newLink = async (user: User) => {
    try {
      const result = await api.post<{ link: string; linkDays: number; reset: boolean }>(`/api/admin/users/${user.id}/link`);
      setLinkResult({
        ...result,
        name: displayName(user),
        userId: user.id,
        email: user.email,
        title: result.reset ? "Konto zurückgesetzt" : "Neuer Einladungslink",
      });
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof Error ? err.message : String(err) });
    }
    setConfirmReset(null);
    await load();
  };

  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Nutzer</Title>
        <Button leftSection={<IconUserPlus size={18} />} onClick={() => setCreating(true)}>
          Nutzer anlegen
        </Button>
      </Group>
      <Text size="sm" c="dimmed">
        Neue Nutzer bekommen einen Einladungslink und legen damit ihr Passwort selbst fest. Ändert sich Rolle oder
        Zugang, wird die Person sofort abgemeldet.
      </Text>
      {error && <Alert color="red">{error}</Alert>}
      {!users ? (
        <Loader />
      ) : (
        <Table striped highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Rolle</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Zugang</Table.Th>
              <Table.Th>Letzte Anmeldung</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {users.map((user) => {
              const self = user.id === me.user.id;
              return (
                <Table.Tr key={user.id}>
                  <Table.Td>
                    <Group gap="xs">
                      <Stack gap={0}>
                        <Text size="sm">{displayName(user)}</Text>
                        <Text size="xs" c="dimmed">
                          {user.email}
                        </Text>
                      </Stack>
                      {self && (
                        <Badge size="xs" variant="light">
                          Sie
                        </Badge>
                      )}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    <Tooltip label="Die eigene Rolle ändert ein anderer Admin." disabled={!self}>
                      <Select
                        size="xs"
                        w={140}
                        disabled={self}
                        allowDeselect={false}
                        value={user.role}
                        data={ROLE_OPTIONS}
                        onChange={(value) => value && value !== user.role && void update(user, { role: value as Role })}
                      />
                    </Tooltip>
                  </Table.Td>
                  <Table.Td miw={150}>
                    <UserStatus user={user} />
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
                  <Table.Td>
                    {!self && (
                      <Button
                        size="xs"
                        variant="subtle"
                        onClick={() => (user.hasPassword || user.totpEnabled ? setConfirmReset(user) : void newLink(user))}
                      >
                        {user.hasPassword || user.totpEnabled ? "Zurücksetzen" : "Neuer Link"}
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}

      <CreateUserModal
        opened={creating}
        onClose={() => setCreating(false)}
        onCreated={(result) => {
          setCreating(false);
          setLinkResult(result);
          void load();
        }}
      />

      <Modal opened={confirmReset !== null} onClose={() => setConfirmReset(null)} title="Konto zurücksetzen?">
        {confirmReset && (
          <Stack>
            <Text size="sm">
              Passwort und zweiter Faktor von <b>{displayName(confirmReset)}</b> werden gelöscht, alle Anmeldungen
              beendet. Sie bekommen einen Link, mit dem die Person ein neues Passwort festlegt.
            </Text>
            <Group justify="flex-end">
              <Button variant="subtle" onClick={() => setConfirmReset(null)}>
                Abbrechen
              </Button>
              <Button color="red" onClick={() => void newLink(confirmReset)}>
                Zurücksetzen
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>

      <Modal
        opened={linkResult !== null}
        onClose={() => {
          setLinkResult(null);
          setMailedTo(null);
        }}
        title={linkResult?.title}
        size="lg"
      >
        {linkResult && (
          <Stack>
            <Text size="sm">
              Geben Sie diesen Link an <b>{linkResult.name}</b> weiter, z.B. per E-Mail oder Chat. Er gilt{" "}
              {linkResult.linkDays} Tage und nur einmal. Darüber legt die Person ihr Passwort fest.
            </Text>
            <Code block style={{ wordBreak: "break-all", whiteSpace: "pre-wrap" }}>
              {linkResult.link}
            </Code>
            {mailedTo && (
              <Text size="sm" c="dimmed">
                Der Link geht per E-Mail an {mailedTo}.
              </Text>
            )}
            <Group justify="flex-end">
              <Tooltip
                label={mailReady ? `An ${linkResult.email} senden` : "Erst den E-Mail-Versand auf der Seite „Regeln“ einrichten."}
                withArrow
              >
                <Button variant="default" onClick={() => void sendLink(linkResult)} loading={mailing} disabled={!mailReady || mailedTo !== null}>
                  Per E-Mail senden
                </Button>
              </Tooltip>
              <CopyButton value={linkResult.link}>
                {({ copied, copy }) => <Button onClick={copy}>{copied ? "Kopiert" : "Link kopieren"}</Button>}
              </CopyButton>
            </Group>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}

function UserStatus({ user }: { user: User }) {
  if (user.lockedUntil) {
    return (
      <Tooltip label={`Zu viele Fehlversuche, gesperrt bis ${formatDateTime(user.lockedUntil)}`}>
        <Badge color="red" variant="light" style={{ overflow: "visible" }}>
          gesperrt
        </Badge>
      </Tooltip>
    );
  }
  if (!user.hasPassword) {
    return (
      <Tooltip label={user.linkExpiresAt ? `Link gilt bis ${formatDateTime(user.linkExpiresAt)}` : "Link abgelaufen"}>
        <Badge color={user.linkExpiresAt ? "yellow" : "gray"} variant="light" style={{ overflow: "visible" }}>
          {user.linkExpiresAt ? "Einladung offen" : "Link abgelaufen"}
        </Badge>
      </Tooltip>
    );
  }
  return (
    <Badge color={user.totpEnabled ? "green" : "gray"} variant="light" style={{ overflow: "visible" }}>
      {user.totpEnabled ? "mit 2. Faktor" : "nur Passwort"}
    </Badge>
  );
}

function CreateUserModal({
  opened,
  onClose,
  onCreated,
}: {
  opened: boolean;
  onClose: () => void;
  onCreated: (result: LinkResult) => void;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("mitarbeiter");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ link: string; linkDays: number; user: { id: string; email: string } }>("/api/admin/users", {
        displayName: name,
        email,
        role,
      });
      onCreated({ link: result.link, linkDays: result.linkDays, name, title: "Nutzer angelegt", userId: result.user.id, email: result.user.email });
      setName("");
      setEmail("");
      setRole("mitarbeiter");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Nutzer anlegen">
      <form onSubmit={submit}>
        <Stack>
          <TextInput label="Name" required value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <TextInput
            label="E-Mail-Adresse"
            description="Damit meldet sich die Person an."
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.currentTarget.value)}
          />
          <Select
            label="Rolle"
            allowDeselect={false}
            data={ROLE_OPTIONS}
            value={role}
            onChange={(value) => value && setRole(value as Role)}
          />
          {role === "admin" && (
            <Text size="xs" c="dimmed">
              Admins richten bei der ersten Anmeldung einen zweiten Faktor ein.
            </Text>
          )}
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="flex-end">
            <Button variant="subtle" onClick={onClose}>
              Abbrechen
            </Button>
            <Button type="submit" loading={busy}>
              Anlegen und Link erzeugen
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
