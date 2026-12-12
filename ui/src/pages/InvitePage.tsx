import { Alert, Button, Center, Loader, Paper, Stack, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import { api } from "../api";
import { PasswordFields, passwordFieldsProblem } from "../components/PasswordFields";

interface LinkInfo {
  purpose: "invite" | "reset";
  email: string;
  displayName: string | null;
  expiresAt: string;
}

/** Einladungs- oder Rücksetz-Link: Die Person setzt hier ihr Passwort selbst. */
export function InvitePage({ token }: { token: string }) {
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<LinkInfo>(`/api/links/${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [token]);

  const problem = passwordFieldsProblem(password, repeat);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/links/${encodeURIComponent(token)}`, { password });
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Center mih="100vh" p="md">
      <Paper withBorder shadow="sm" p="xl" w={460}>
        <Stack>
          <Title order={2}>data-town</Title>
          {!info && !error && <Loader />}
          {!info && error && <Alert color="red">{error}</Alert>}
          {info && done && (
            <>
              <Alert color="green" title="Passwort gespeichert">
                Sie können sich jetzt mit {info.email} anmelden.
              </Alert>
              <Button component="a" href="/">
                Zur Anmeldung
              </Button>
            </>
          )}
          {info && !done && (
            <form onSubmit={submit}>
              <Stack>
                <Text>
                  {info.purpose === "invite" ? "Willkommen" : "Neues Passwort"}
                  {info.displayName ? `, ${info.displayName}` : ""}.{" "}
                  {info.purpose === "invite"
                    ? "Legen Sie Ihr Passwort fest, um Ihr Konto zu aktivieren."
                    : "Ihr Konto wurde zurückgesetzt. Legen Sie ein neues Passwort fest."}
                </Text>
                <Text size="sm" c="dimmed">
                  Anmeldename: {info.email}
                </Text>
                <PasswordFields password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} />
                {error && <Alert color="red">{error}</Alert>}
                <Button type="submit" loading={busy} disabled={problem !== null}>
                  Passwort speichern
                </Button>
              </Stack>
            </form>
          )}
        </Stack>
      </Paper>
    </Center>
  );
}
