import { Alert, Button, Center, Container, Paper, Stack, Stepper, Text, TextInput, Title } from "@mantine/core";
import { IconLogin } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { api, ApiError, LOGIN_ERRORS, type IdpSettings } from "../api";
import { queryParam } from "../router";
import { IdpForm } from "./IdpForm";

interface SetupState {
  redirectUri: string;
  idp: IdpSettings | null;
}

/**
 * Ersteinrichtung in drei Schritten:
 * 1. Einrichtungscode aus dem Log der Instanz eingeben,
 * 2. Login-Dienst (OIDC) eintragen,
 * 3. als erster Admin anmelden.
 */
export function SetupPage({ version }: { version: string }) {
  const [step, setStep] = useState(0);
  const [state, setState] = useState<SetupState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loginError = queryParam("error");

  const loadState = async () => {
    try {
      const next = await api.get<SetupState>("/api/setup/state");
      setState(next);
      setStep(next.idp ? 2 : 1);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void loadState();
  }, []);

  const submitCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/setup/code", { code });
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh" p="md">
      <Container size={640} w="100%">
        <Paper withBorder shadow="sm" p="xl">
          <Stack>
            <div>
              <Title order={2}>data-town einrichten</Title>
              <Text c="dimmed" size="sm">
                Version {version}
              </Text>
            </div>
            {loginError && (
              <Alert color="red" title="Anmeldung nicht möglich">
                {LOGIN_ERRORS[loginError] ?? "Die Anmeldung ist fehlgeschlagen."}
              </Alert>
            )}
            <Stepper active={step} onStepClick={(next) => next < step && setStep(next)} size="sm">
              <Stepper.Step label="Code" description="aus dem Log">
                <form onSubmit={submitCode}>
                  <Stack mt="md">
                    <Text size="sm">
                      Beim Start schreibt die Instanz einen Einrichtungscode in ihr Log. In Coolify finden Sie ihn
                      unter <b>Logs</b> des Dienstes <b>web</b> (Zeile „Einrichtungscode: …“).
                    </Text>
                    <TextInput
                      label="Einrichtungscode"
                      placeholder="XXXX-XXXX-XXXX"
                      required
                      value={code}
                      onChange={(e) => setCode(e.currentTarget.value)}
                    />
                    {error && <Alert color="red">{error}</Alert>}
                    <Button type="submit" loading={busy}>
                      Weiter
                    </Button>
                  </Stack>
                </form>
              </Stepper.Step>
              <Stepper.Step label="Login-Dienst" description="OIDC eintragen">
                {state && (
                  <Stack mt="md">
                    <IdpForm
                      initial={state.idp}
                      redirectUri={state.redirectUri}
                      submitLabel="Verbindung prüfen und speichern"
                      onSubmit={async (values) => {
                        await api.post("/api/setup/idp", values);
                        await loadState();
                      }}
                    />
                  </Stack>
                )}
              </Stepper.Step>
              <Stepper.Step label="Erster Admin" description="anmelden">
                <Stack mt="md">
                  <Text size="sm">
                    Der Login-Dienst ist eingerichtet. Melden Sie sich jetzt an. Wer sich hier anmeldet, wird{" "}
                    <b>erster Admin</b> von data-town. Danach ist die Einrichtung abgeschlossen.
                  </Text>
                  {state?.idp?.requireAdminMfa && (
                    <Alert variant="light" color="yellow">
                      Für Admins ist ein zweiter Faktor verlangt. Meldet der Login-Dienst keinen, schlägt die Anmeldung
                      fehl. Sie können das im vorigen Schritt abschalten.
                    </Alert>
                  )}
                  <Button leftSection={<IconLogin size={18} />} component="a" href="/auth/login?purpose=setup">
                    Als erster Admin anmelden
                  </Button>
                </Stack>
              </Stepper.Step>
            </Stepper>
          </Stack>
        </Paper>
      </Container>
    </Center>
  );
}
