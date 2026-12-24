import { Alert, Button, CopyButton, Stack, Textarea, TextInput } from "@mantine/core";
import { IconCheck, IconCopy, IconPlugConnected } from "@tabler/icons-react";
import { useState } from "react";
import { api, ApiError } from "../api";
import { HEALTH_COLORS } from "./CityMap";
import { InfoLabel } from "./parts";

interface ProbeResult {
  checks: { id: string; label: string; status: "green" | "yellow" | "red"; message: string }[];
  report: string;
}

/**
 * „Anbindung prüfen“ (KONZEPT.md, Abschnitt 5): Server ansehen, für den es noch keine Quelle gibt. Den Bericht gibt der
 * Admin selbst weiter, Data Town sendet nichts.
 */
export function ProbeForm() {
  const [address, setAddress] = useState("");
  const [purpose, setPurpose] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProbeResult | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.post<ProbeResult>("/api/admin/sources/probe", { address, purpose }));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Die Prüfung ist fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" p="sm">
            {error}
          </Alert>
        )}
        <TextInput
          label={
            <InfoLabel info="Data Town prüft den Server aus dem Netz dieser Instanz: Erreichbarkeit, Zertifikat, Anmeldearten und bekannte Schnittstellen. Ohne Zugangsdaten.">
              Adresse des Servers
            </InfoLabel>
          }
          aria-label="Adresse des Servers"
          placeholder="mail.firma.de"
          value={address}
          onChange={(event) => setAddress(event.currentTarget.value)}
          maxLength={500}
          required
          withAsterisk={false}
        />
        <Textarea
          label={<InfoLabel info="Dieser Text steht unverändert im Bericht. Bitte keine Namen, Adressen oder Passwörter.">Was soll angebunden werden?</InfoLabel>}
          aria-label="Was soll angebunden werden?"
          placeholder="z.B. Mails und Kalender aus Exchange"
          value={purpose}
          onChange={(event) => setPurpose(event.currentTarget.value)}
          maxLength={1000}
          autosize
          minRows={2}
          required
          withAsterisk={false}
        />
        <Button type="submit" loading={busy} leftSection={<IconPlugConnected size={15} />}>
          Anbindung prüfen
        </Button>
        {result && (
          <>
            <Stack gap={6} role="status">
              {result.checks.map((check) => (
                <div key={check.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
                  <span className="dt-dot large" style={{ background: HEALTH_COLORS[check.status], marginTop: 5, flexShrink: 0 }} />
                  <span>
                    <b style={{ fontWeight: 500 }}>{check.label}</b>
                    <span style={{ color: "var(--dt-text-2)" }}>: {check.message}</span>
                  </span>
                </div>
              ))}
            </Stack>
            <Textarea
              label={
                <InfoLabel info="Data Town sendet nichts. Kopieren Sie den Bericht und schicken Sie ihn dem Anbieter von Data Town. Name und IP-Adresse des Servers sind ersetzt.">
                  Technischer Bericht
                </InfoLabel>
              }
              aria-label="Technischer Bericht"
              value={result.report}
              readOnly
              autosize
              minRows={6}
              maxRows={14}
              styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)", fontSize: 11 } }}
            />
            <CopyButton value={result.report}>
              {({ copied, copy }) => (
                <Button variant="default" onClick={copy} leftSection={copied ? <IconCheck size={15} /> : <IconCopy size={15} />}>
                  {copied ? "Kopiert" : "Bericht kopieren"}
                </Button>
              )}
            </CopyButton>
          </>
        )}
      </Stack>
    </form>
  );
}
