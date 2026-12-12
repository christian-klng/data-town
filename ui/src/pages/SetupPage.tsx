import { Alert, Button, Center, Container, Paper, Stack, Stepper, Text, TextInput, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { PasswordFields, passwordFieldsProblem } from "../components/PasswordFields";
import { TotpSetup } from "../components/TotpSetup";

/**
 * Ersteinrichtung in drei Schritten:
 * 1. Einrichtungscode aus dem Log der Instanz eingeben,
 * 2. ersten Admin mit Passwort anlegen,
 * 3. zweiten Faktor einrichten. Danach ist man angemeldet.
 */
export function SetupPage({ version }: { version: string }) {
  const [step, setStep] = useState(0);
  const [code, setCode] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Code schon eingegeben (z.B. nach einem Neuladen)? Dann direkt zum zweiten Schritt.
    api
      .get("/api/setup/state")
      .then(() => setStep(1))
      .catch((err: unknown) => {
        if (!(err instanceof ApiError && err.status === 401)) setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.code === "setup_session") setStep(0);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await api.post("/api/setup/code", { code });
      setStep(1);
    });
  };

  const problem = passwordFieldsProblem(password, repeat);
  const submitAdmin = (event: React.FormEvent) => {
    event.preventDefault();
    if (problem) return setError(problem);
    void run(async () => {
      await api.post("/api/setup/admin", { displayName, email, password });
      setPassword("");
      setRepeat("");
      setStep(2);
    });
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
            <Stepper active={step} size="sm" allowNextStepsSelect={false}>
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
              <Stepper.Step label="Erster Admin" description="Konto anlegen">
                <form onSubmit={submitAdmin}>
                  <Stack mt="md">
                    <Text size="sm">
                      Legen Sie Ihr eigenes Konto an. Es wird der erste Admin von data-town. Weitere Nutzer legen Sie
                      danach in der App an.
                    </Text>
                    <TextInput
                      label="Name"
                      autoComplete="name"
                      required
                      value={displayName}
                      onChange={(e) => setDisplayName(e.currentTarget.value)}
                    />
                    <TextInput
                      label="E-Mail-Adresse"
                      description="Damit melden Sie sich an."
                      type="email"
                      autoComplete="username"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.currentTarget.value)}
                    />
                    <PasswordFields password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} label="Passwort" />
                    {error && <Alert color="red">{error}</Alert>}
                    <Button type="submit" loading={busy} disabled={problem !== null}>
                      Konto anlegen
                    </Button>
                  </Stack>
                </form>
              </Stepper.Step>
              <Stepper.Step label="Zweiter Faktor" description="für Admins Pflicht">
                <Stack mt="md">
                  {error && <Alert color="red">{error}</Alert>}
                  <TotpSetup onDone={() => (window.location.href = "/")} doneLabel="Einrichtung abschließen" />
                </Stack>
              </Stepper.Step>
            </Stepper>
          </Stack>
        </Paper>
      </Container>
    </Center>
  );
}
