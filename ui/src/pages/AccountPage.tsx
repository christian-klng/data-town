import { Alert, Badge, Button, Card, Group, Loader, PasswordInput, Stack, Text, TextInput, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, formatDateTime, type Me, type MyAccount } from "../api";
import { PasswordFields, passwordFieldsProblem } from "../components/PasswordFields";
import { RecoveryCodes } from "../components/RecoveryCodes";
import { TotpSetup } from "../components/TotpSetup";

interface AccountInfo {
  totpEnabled: boolean;
  totpRequired: boolean;
  recoveryCodesLeft: number;
}

export function AccountPage({ me }: { me: Me }) {
  return (
    <Stack maw={640}>
      <Title order={2}>Mein Konto</Title>
      <Text size="sm" c="dimmed">
        Angemeldet als {me.user.email}
      </Text>
      <PasswordCard />
      <SecondFactorCard />
      <MailboxCard />
    </Stack>
  );
}

function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = passwordFieldsProblem(password, repeat);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/account/password", { current, password });
      setCurrent("");
      setPassword("");
      setRepeat("");
      notifications.show({ color: "green", message: "Passwort geändert. Andere Anmeldungen wurden beendet." });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card withBorder>
      <form onSubmit={submit}>
        <Stack>
          <Title order={4}>Passwort ändern</Title>
          <PasswordInput
            label="Bisheriges Passwort"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => setCurrent(e.currentTarget.value)}
          />
          <PasswordFields password={password} repeat={repeat} onPassword={setPassword} onRepeat={setRepeat} />
          {error && <Alert color="red">{error}</Alert>}
          <Group>
            <Button type="submit" loading={busy} disabled={!current || problem !== null}>
              Passwort ändern
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}

type Mode = "view" | "setup" | "renew" | "disable";

function SecondFactorCard() {
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [mode, setMode] = useState<Mode>("view");
  const [code, setCode] = useState("");
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setInfo(await api.get<AccountInfo>("/api/account"));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const reset = async () => {
    setMode("view");
    setCode("");
    setNewCodes(null);
    setError(null);
    await load();
  };

  const submitCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "renew") {
        const result = await api.post<{ recoveryCodes: string[] }>("/api/account/recovery-codes", { code });
        setNewCodes(result.recoveryCodes);
      } else {
        await api.post("/api/account/totp/disable", { code });
        notifications.show({ message: "Zweiter Faktor abgeschaltet." });
        await reset();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!info) return <Loader />;

  return (
    <Card withBorder>
      <Stack>
        <Group justify="space-between">
          <Title order={4}>Zweiter Faktor</Title>
          <Badge color={info.totpEnabled ? "green" : "gray"} variant="light">
            {info.totpEnabled ? "eingerichtet" : "nicht eingerichtet"}
          </Badge>
        </Group>

        {mode === "view" && !info.totpEnabled && (
          <>
            <Text size="sm">
              Mit einem zweiten Faktor braucht man zum Anmelden neben dem Passwort einen Code aus einer Authenticator-App
              auf dem Handy. Ein gestohlenes Passwort allein reicht dann nicht.
            </Text>
            <Group>
              <Button onClick={() => setMode("setup")}>Einrichten</Button>
            </Group>
          </>
        )}
        {mode === "setup" && <TotpSetup onDone={() => void reset()} doneLabel="Fertig" />}

        {mode === "view" && info.totpEnabled && (
          <>
            <Text size="sm">
              Noch {info.recoveryCodesLeft} von 10 Wiederherstellungscodes übrig.
              {info.recoveryCodesLeft <= 3 && " Erzeugen Sie bald neue."}
            </Text>
            <Group>
              <Button variant="light" onClick={() => setMode("renew")}>
                Neue Wiederherstellungscodes
              </Button>
              {!info.totpRequired && (
                <Button variant="light" color="red" onClick={() => setMode("disable")}>
                  Abschalten
                </Button>
              )}
            </Group>
            {info.totpRequired && (
              <Text size="xs" c="dimmed">
                Für Admins ist der zweite Faktor Pflicht und lässt sich nicht abschalten.
              </Text>
            )}
          </>
        )}

        {(mode === "renew" || mode === "disable") && !newCodes && (
          <form onSubmit={submitCode}>
            <Stack>
              <TextInput
                label="Aktueller Code aus der App"
                description="Zur Bestätigung. Ein Wiederherstellungscode geht auch."
                autoComplete="one-time-code"
                required
                value={code}
                onChange={(e) => setCode(e.currentTarget.value)}
              />
              {error && <Alert color="red">{error}</Alert>}
              <Group>
                <Button type="submit" loading={busy} color={mode === "disable" ? "red" : undefined}>
                  {mode === "renew" ? "Neue Codes erzeugen" : "Zweiten Faktor abschalten"}
                </Button>
                <Button variant="subtle" onClick={() => void reset()}>
                  Abbrechen
                </Button>
              </Group>
            </Stack>
          </form>
        )}
        {newCodes && <RecoveryCodes codes={newCodes} onDone={() => void reset()} doneLabel="Fertig" />}
      </Stack>
    </Card>
  );
}

const CHECK_TEXT: Record<MyAccount["checkStatus"], string> = {
  unknown: "noch nicht geprüft",
  ok: "funktioniert",
  invalid: "vom Mailserver abgelehnt, bitte neu hinterlegen",
  missing: "fehlt",
};

/**
 * Eigenes Postfach in Mail-Quellen. Beim Master-User nur zur Ansicht; bei „App-Passwort pro Person“ hinterlegt
 * jede Person ihr App-Passwort hier selbst. Es liegt verschlüsselt im Tresor, ein Admin kann es widerrufen.
 */
function MailboxCard() {
  const [accounts, setAccounts] = useState<MyAccount[] | null>(null);
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const result = await api.get<{ accounts: MyAccount[] }>("/api/my/accounts");
    setAccounts(result.accounts);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!accounts || accounts.length === 0) return null;

  const save = async (account: MyAccount) => {
    setBusy(account.sourceId);
    setErrors((current) => ({ ...current, [account.sourceId]: "" }));
    try {
      await api.put(`/api/my/accounts/${account.sourceId}`, { password: passwords[account.sourceId] ?? "" });
      setPasswords((current) => ({ ...current, [account.sourceId]: "" }));
      notifications.show({ color: "green", message: "App-Passwort geprüft und gespeichert." });
      await load();
    } catch (err) {
      setErrors((current) => ({ ...current, [account.sourceId]: err instanceof ApiError ? err.message : String(err) }));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (account: MyAccount) => {
    setBusy(account.sourceId);
    try {
      await api.delete(`/api/my/accounts/${account.sourceId}/secret`);
      notifications.show({ color: "green", message: "App-Passwort gelöscht. Die KI erreicht Ihr Postfach nicht mehr." });
      await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card withBorder>
      <Stack>
        <Title order={4}>Postfach</Title>
        {accounts.map((account) => (
          <Stack key={account.sourceId} gap="xs">
            <Group gap="xs">
              <Text fw={500}>{account.sourceName}</Text>
              {account.host && (
                <Text size="sm" c="dimmed">
                  {account.host}
                </Text>
              )}
              {account.login && <Badge variant="light">{account.login}</Badge>}
            </Group>
            {account.removed ? (
              <Text size="sm" c="dimmed">
                Ein Admin hat die Zuordnung Ihres Postfachs entfernt. Bei Fragen bitte an einen Admin wenden.
              </Text>
            ) : account.mode === "master" ? (
              <Text size="sm" c="dimmed">
                {account.login
                  ? `Ihr Postfach ist zugeordnet (${account.origin === "manual" ? "von einem Admin" : "über Ihre E-Mail-Adresse"}). Welche Ordner eine KI nutzen darf, legt ein Admin fest.`
                  : "Ihr Postfach ist noch nicht zugeordnet. Das geschieht über Ihre E-Mail-Adresse beim nächsten Abgleich oder durch einen Admin."}
              </Text>
            ) : (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void save(account);
                }}
              >
                <Stack gap="xs">
                  <Text size="sm" c="dimmed">
                    {account.hasSecret
                      ? `App-Passwort hinterlegt${account.secretSetAt ? ` am ${formatDateTime(account.secretSetAt)}` : ""}, ${CHECK_TEXT[account.checkStatus]}.`
                      : `Damit eine KI Ihr Postfach ${account.suggestedLogin} nutzen kann, erzeugen Sie bei Ihrem Mailanbieter ein App-Passwort und tragen es hier ein. Data Town prüft es mit einer Anmeldung.`}
                  </Text>
                  {errors[account.sourceId] && (
                    <Alert color="red" variant="light" p="xs">
                      {errors[account.sourceId]}
                    </Alert>
                  )}
                  <Group align="flex-end" gap="xs">
                    <PasswordInput
                      label={account.hasSecret ? "Neues App-Passwort" : "App-Passwort"}
                      value={passwords[account.sourceId] ?? ""}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setPasswords((current) => ({ ...current, [account.sourceId]: value }));
                      }}
                      autoComplete="new-password"
                      style={{ flex: 1 }}
                      required
                    />
                    <Button type="submit" loading={busy === account.sourceId}>
                      Prüfen und speichern
                    </Button>
                  </Group>
                  {account.hasSecret && (
                    <Button variant="subtle" color="red" size="compact-sm" style={{ alignSelf: "flex-start" }} onClick={() => void remove(account)} loading={busy === account.sourceId}>
                      App-Passwort löschen
                    </Button>
                  )}
                </Stack>
              </form>
            )}
          </Stack>
        ))}
      </Stack>
    </Card>
  );
}
