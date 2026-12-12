import { Alert, Button, Center, Paper, Stack, Text, Title } from "@mantine/core";
import { IconLogin } from "@tabler/icons-react";
import { LOGIN_ERRORS, type Status } from "../api";
import { queryParam } from "../router";

export function LoginPage({ status }: { status: Status }) {
  const error = queryParam("error");
  return (
    <Center h="100vh" p="md">
      <Paper withBorder shadow="sm" p="xl" w={420}>
        <Stack>
          <Title order={2}>data-town</Title>
          <Text c="dimmed">Zentrale Steuerung des KI-Zugriffs auf Ihre Daten.</Text>
          {error && (
            <Alert color="red" title="Anmeldung nicht möglich">
              {LOGIN_ERRORS[error] ?? "Die Anmeldung ist fehlgeschlagen."}
            </Alert>
          )}
          <Button size="md" leftSection={<IconLogin size={18} />} component="a" href="/auth/login">
            Anmelden mit {status.idpName ?? "Login-Dienst"}
          </Button>
          <Text size="xs" c="dimmed" ta="center">
            Version {status.version}
          </Text>
        </Stack>
      </Paper>
    </Center>
  );
}
