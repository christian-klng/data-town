import { Alert, Loader, Stack, Text, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useEffect, useState } from "react";
import { api, type IdpSettings } from "../api";
import { IdpForm } from "./IdpForm";

export function IdpSettingsPage() {
  const [data, setData] = useState<{ idp: IdpSettings | null; redirectUri: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    api
      .get<{ idp: IdpSettings | null; redirectUri: string }>("/api/admin/idp")
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [version]);

  return (
    <Stack maw={720}>
      <Title order={2}>Login-Dienst</Title>
      <Text size="sm" c="dimmed">
        Anbindung an Ihren Identity Provider über OpenID Connect. Jede Änderung wird vor dem Speichern geprüft und
        protokolliert.
      </Text>
      <Alert variant="light" color="yellow">
        Wechseln Sie die Issuer-Adresse, erkennt data-town bestehende Nutzer nicht wieder: Sie werden beim nächsten
        Login neu angelegt.
      </Alert>
      {error && <Alert color="red">{error}</Alert>}
      {!data ? (
        <Loader />
      ) : (
        <IdpForm
          key={version}
          initial={data.idp}
          redirectUri={data.redirectUri}
          submitLabel="Prüfen und speichern"
          onSubmit={async (values) => {
            await api.put("/api/admin/idp", values);
            notifications.show({ color: "green", message: "Login-Dienst gespeichert" });
            setVersion((v) => v + 1);
          }}
        />
      )}
    </Stack>
  );
}
