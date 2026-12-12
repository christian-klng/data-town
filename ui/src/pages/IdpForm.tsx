import { Alert, Button, Code, CopyButton, Group, PasswordInput, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import type { IdpSettings } from "../api";

export interface IdpFormValues {
  displayName: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  requireAdminMfa: boolean;
}

/** Formular für die Anbindung an den Login-Dienst (OIDC). Wird in der Einrichtung und in den Einstellungen genutzt. */
export function IdpForm({
  initial,
  redirectUri,
  submitLabel,
  onSubmit,
}: {
  initial: IdpSettings | null;
  redirectUri: string;
  submitLabel: string;
  onSubmit: (values: IdpFormValues) => Promise<void>;
}) {
  const [values, setValues] = useState<IdpFormValues>({
    displayName: initial?.displayName ?? "",
    issuer: initial?.issuer ?? "",
    clientId: initial?.clientId ?? "",
    clientSecret: "",
    scopes: initial?.scopes ?? "openid email profile",
    requireAdminMfa: initial?.requireAdminMfa ?? true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof IdpFormValues>(key: K, value: IdpFormValues[K]) =>
    setValues((current) => ({ ...current, [key]: value }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(values);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <Stack>
        <Alert variant="light" title="Im Login-Dienst eintragen">
          <Text size="sm">
            Legen Sie im Login-Dienst (z.B. Microsoft Entra ID, Google, Authentik) eine Anwendung vom Typ OpenID
            Connect an. Als Redirect-URI tragen Sie diese Adresse ein:
          </Text>
          <Group gap="xs" mt="xs">
            <Code>{redirectUri}</Code>
            <CopyButton value={redirectUri}>
              {({ copied, copy }) => (
                <Button size="compact-xs" variant="light" onClick={copy}>
                  {copied ? "Kopiert" : "Kopieren"}
                </Button>
              )}
            </CopyButton>
          </Group>
        </Alert>
        <TextInput
          label="Anzeigename"
          description="Erscheint auf dem Login-Knopf, z.B. „Microsoft“ oder „Firmen-Login“."
          required
          value={values.displayName}
          onChange={(e) => set("displayName", e.currentTarget.value)}
        />
        <TextInput
          label="Issuer-Adresse"
          description="Adresse des Login-Dienstes, z.B. https://login.microsoftonline.com/<tenant-id>/v2.0"
          required
          value={values.issuer}
          onChange={(e) => set("issuer", e.currentTarget.value)}
        />
        <TextInput
          label="Client-ID"
          required
          value={values.clientId}
          onChange={(e) => set("clientId", e.currentTarget.value)}
        />
        <PasswordInput
          label="Client-Secret"
          description={initial?.hasClientSecret ? "Leer lassen, um das gespeicherte Secret zu behalten." : undefined}
          required={!initial?.hasClientSecret}
          value={values.clientSecret}
          onChange={(e) => set("clientSecret", e.currentTarget.value)}
        />
        <TextInput
          label="Scopes"
          value={values.scopes}
          onChange={(e) => set("scopes", e.currentTarget.value)}
        />
        <Switch
          label="Admins brauchen einen zweiten Faktor"
          description="Der Login-Dienst muss bei Admins einen zweiten Faktor bestätigen (OIDC-Claim „amr“). Abschalten nur, wenn der Login-Dienst das nicht meldet – die Änderung wird protokolliert."
          checked={values.requireAdminMfa}
          onChange={(e) => set("requireAdminMfa", e.currentTarget.checked)}
        />
        {error && <Alert color="red">{error}</Alert>}
        <Group>
          <Button type="submit" loading={busy}>
            {submitLabel}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
