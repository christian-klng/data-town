import { Alert, Button, Code, Group, Image, Loader, PinInput, Stack, Text } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { api, type TotpSetupStart } from "../api";
import { RecoveryCodes } from "./RecoveryCodes";

/**
 * Einrichtung des zweiten Faktors: QR-Code scannen, Code bestätigen, Wiederherstellungscodes sichern.
 * Funktioniert im Login-Zwischenschritt (Admins), in der Ersteinrichtung und unter „Mein Konto“.
 */
export function TotpSetup({ onDone, doneLabel = "Weiter" }: { onDone: () => void; doneLabel?: string }) {
  const [start, setStart] = useState<TotpSetupStart | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    // Nur einmal starten (React ruft Effekte in der Entwicklung doppelt auf), sonst gilt ein anderer Schlüssel.
    if (started.current) return;
    started.current = true;
    api
      .post<TotpSetupStart>("/api/auth/totp-setup/start")
      .then(setStart)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const confirm = async (value = code) => {
    if (value.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.post<{ recoveryCodes: string[] }>("/api/auth/totp-setup/confirm", { code: value });
      setRecoveryCodes(result.recoveryCodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  if (recoveryCodes) {
    return <RecoveryCodes codes={recoveryCodes} onDone={onDone} doneLabel={doneLabel} />;
  }
  if (!start) return error ? <Alert color="red">{error}</Alert> : <Loader />;

  return (
    <Stack>
      <Text size="sm">
        Scannen Sie den QR-Code mit einer Authenticator-App, z.B. Google oder Microsoft Authenticator, 1Password oder
        Bitwarden. Geben Sie dann den 6-stelligen Code aus der App ein.
      </Text>
      <Group align="flex-start" gap="xl">
        <Image src={start.qr} w={180} h={180} radius="sm" alt="QR-Code für die Authenticator-App" />
        <Stack gap={4} maw={320}>
          <Text size="sm" c="dimmed">
            Kein Scan möglich? Schlüssel von Hand eintragen:
          </Text>
          <Code style={{ wordBreak: "break-all" }}>{start.secret.replace(/(.{4})/g, "$1 ").trim()}</Code>
        </Stack>
      </Group>
      <PinInput
        length={6}
        type="number"
        oneTimeCode
        value={code}
        onChange={setCode}
        onComplete={(value) => void confirm(value)}
        disabled={busy}
        aria-label="Code aus der Authenticator-App"
      />
      {error && <Alert color="red">{error}</Alert>}
      <Group>
        <Button onClick={() => void confirm()} loading={busy} disabled={code.length !== 6}>
          Bestätigen
        </Button>
      </Group>
    </Stack>
  );
}
