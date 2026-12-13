import { Alert, Button, Center, Paper, PasswordInput, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconLogin } from "@tabler/icons-react";
import { useState } from "react";
import { api, ApiError, type LoginStep, type Status } from "../api";
import { TotpSetup } from "../components/TotpSetup";

type Step = "password" | "totp" | "totp_setup";

export function LoginPage({ status }: { status: Status }) {
  const [step, setStep] = useState<Step>("password");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Zurück zur aufgerufenen Seite, z.B. zur Zustimmung beim Verbinden eines KI-Werkzeugs.
  const finish = () => {
    window.location.href = window.location.pathname + window.location.search;
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.code === "challenge_expired") {
        setStep("password");
        setCode("");
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const { next } = await api.post<{ next: LoginStep }>("/api/auth/login", { email, password });
      setPassword("");
      if (next === "done") finish();
      else setStep(next);
    });
  };

  const submitCode = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await api.post("/api/auth/second-factor", { code });
      finish();
    });
  };

  return (
    <Center mih="100vh" p="md">
      <Paper withBorder shadow="sm" p="xl" w={step === "totp_setup" ? 560 : 420}>
        <Stack>
          <Title order={2}>Data Town</Title>
          {step === "password" && (
            <form onSubmit={submitPassword}>
              <Stack>
                <Text c="dimmed">Zentrale Steuerung des KI-Zugriffs auf Ihre Daten.</Text>
                <TextInput
                  label="E-Mail-Adresse"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.currentTarget.value)}
                />
                <PasswordInput
                  label="Passwort"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.currentTarget.value)}
                />
                {error && <Alert color="red">{error}</Alert>}
                <Button type="submit" size="md" loading={busy} leftSection={<IconLogin size={18} />}>
                  Anmelden
                </Button>
                <Text size="xs" c="dimmed">
                  Passwort vergessen? Ein Admin kann Ihnen einen neuen Link geben.
                </Text>
              </Stack>
            </form>
          )}
          {step === "totp" && (
            <form onSubmit={submitCode}>
              <Stack>
                <Text>Bitte den 6-stelligen Code aus Ihrer Authenticator-App eingeben.</Text>
                <TextInput
                  label="Code"
                  description="Handy nicht zur Hand? Einen Wiederherstellungscode eingeben."
                  autoComplete="one-time-code"
                  inputMode="text"
                  autoFocus
                  required
                  value={code}
                  onChange={(e) => setCode(e.currentTarget.value)}
                />
                {error && <Alert color="red">{error}</Alert>}
                <Button type="submit" loading={busy}>
                  Bestätigen
                </Button>
              </Stack>
            </form>
          )}
          {step === "totp_setup" && (
            <Stack>
              <Alert variant="light" title="Zweiter Faktor einrichten">
                Als Admin brauchen Sie neben dem Passwort einen zweiten Faktor. Das richten Sie einmalig ein.
              </Alert>
              {error && <Alert color="red">{error}</Alert>}
              <TotpSetup onDone={finish} doneLabel="Zur App" />
            </Stack>
          )}
          <Text size="xs" c="dimmed" ta="center">
            Version {status.version}
          </Text>
        </Stack>
      </Paper>
    </Center>
  );
}
