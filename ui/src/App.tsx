import { AppShell, Badge, Burger, Button, Center, Group, Loader, NavLink, Stack, Text, Title } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconHome, IconListDetails, IconLogout, IconUserCircle, IconUsers } from "@tabler/icons-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type Me, type Role, type Status } from "./api";
import { AccountPage } from "./pages/AccountPage";
import { AuditPage } from "./pages/AuditPage";
import { HomePage } from "./pages/HomePage";
import { InvitePage } from "./pages/InvitePage";
import { LoginPage } from "./pages/LoginPage";
import { SetupPage } from "./pages/SetupPage";
import { UsersPage } from "./pages/UsersPage";
import { navigate, usePath } from "./router";

interface Page {
  path: string;
  label: string;
  icon: ReactNode;
  roles: Role[];
  render: (me: Me) => ReactNode;
}

const PAGES: Page[] = [
  { path: "/", label: "Übersicht", icon: <IconHome size={18} />, roles: ["admin", "pruefer", "mitarbeiter"], render: (me) => <HomePage me={me} /> },
  { path: "/admin/nutzer", label: "Nutzer", icon: <IconUsers size={18} />, roles: ["admin"], render: (me) => <UsersPage me={me} /> },
  { path: "/protokoll", label: "Protokoll", icon: <IconListDetails size={18} />, roles: ["admin", "pruefer"], render: () => <AuditPage /> },
  { path: "/konto", label: "Mein Konto", icon: <IconUserCircle size={18} />, roles: ["admin", "pruefer", "mitarbeiter"], render: (me) => <AccountPage me={me} /> },
];

export function App() {
  const path = usePath();
  const [status, setStatus] = useState<Status | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const nextStatus = await api.get<Status>("/api/status");
      setStatus(nextStatus);
      if (!nextStatus.setupComplete) {
        setMe(null);
        return;
      }
      setMe(await api.get<Me>("/api/me"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setMe(null);
      else setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const inviteToken = path.startsWith("/einladung/") ? path.slice("/einladung/".length) : null;

  useEffect(() => {
    if (!inviteToken) void load();
  }, [load, inviteToken]);

  // Einladungs- und Rücksetz-Links funktionieren ohne Anmeldung.
  if (inviteToken) return <InvitePage token={inviteToken} />;

  if (error) {
    return (
      <Center h="100vh">
        <Text c="red">Die App ist nicht erreichbar: {error}</Text>
      </Center>
    );
  }
  if (!status || me === undefined) {
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  }
  if (!status.setupComplete) return <SetupPage version={status.version} />;
  if (!me) return <LoginPage status={status} />;

  return <Shell me={me} status={status} path={path} />;
}

function Shell({ me, status, path }: { me: Me; status: Status; path: string }) {
  const [opened, { toggle, close }] = useDisclosure();
  const pages = PAGES.filter((page) => page.roles.includes(me.user.role));
  const current = pages.find((page) => page.path === path) ?? pages[0]!;

  const logout = async () => {
    await api.post("/api/auth/logout");
    window.location.href = "/";
  };

  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 240, breakpoint: "sm", collapsed: { mobile: !opened } }} padding="lg">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" />
            <Title order={4}>data-town</Title>
          </Group>
          <Group gap="sm">
            <Text size="sm">{me.user.displayName || me.user.email}</Text>
            <Badge variant="light">{me.user.roleLabel}</Badge>
            <Button variant="subtle" size="xs" leftSection={<IconLogout size={16} />} onClick={logout}>
              Abmelden
            </Button>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="sm">
        <Stack gap={4} style={{ flex: 1 }}>
          {pages.map((page) => (
            <NavLink
              key={page.path}
              label={page.label}
              leftSection={page.icon}
              active={page.path === current.path}
              onClick={() => {
                navigate(page.path);
                close();
              }}
            />
          ))}
        </Stack>
        <Text size="xs" c="dimmed">
          Version {status.version}
        </Text>
      </AppShell.Navbar>
      <AppShell.Main>{current.render(me)}</AppShell.Main>
    </AppShell>
  );
}
