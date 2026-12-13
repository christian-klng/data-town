import { Alert, Anchor, Button, SegmentedControl, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { IconBrandGithub, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { api, ApiError } from "../api";

/**
 * Assistent „Quelle anbinden“ im Popup. Bisher gibt es nur GitHub.
 * Die Einstellung (Nur lesen oder Lesen + Entwürfe) bestimmt die Rechte, die die App bei GitHub verlangt.
 * ⚡ Ausführen wird erst danach im Quellen-Popup freigeschaltet, mit einer zweiten Person.
 * Weg 1: App per Manifest bei GitHub anlegen lassen (GitHub leitet danach zurück, dann App installieren).
 * Weg 2: Eine vorhandene App mit App-ID und privatem Schlüssel eintragen.
 */
export function AddSourcePopup({ onClose, onCreated }: { onClose: () => void; onCreated: (sourceId: string) => void }) {
  const [mode, setMode] = useState<"manifest" | "manual">("manifest");
  const [name, setName] = useState("GitHub");
  const [accessLevel, setAccessLevel] = useState<"read" | "draft">("read");
  const [organization, setOrganization] = useState("");
  const [appId, setAppId] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startManifest = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { action, manifest } = await api.post<{ action: string; manifest: string }>("/api/admin/sources/github/manifest", {
        name,
        accessLevel,
        organization: organization.trim() || undefined,
      });
      // GitHub erwartet das Manifest als Formular-POST.
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "manifest";
      input.value = manifest;
      form.appendChild(input);
      document.body.appendChild(form);
      form.submit();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
      setBusy(false);
    }
  };

  const submitManual = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { source } = await api.post<{ source: { id: string } }>("/api/admin/sources/github", { name, appId, privateKey, accessLevel });
      onCreated(source.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dt-popup source" aria-label="Quelle anbinden">
      <div className="dt-popup-head">
        <span className="dt-icon-tile" aria-hidden="true">
          <IconBrandGithub size={16} stroke={1.8} />
        </span>
        <h2 className="dt-popup-title">Quelle anbinden</h2>
        <button type="button" className="dt-close" aria-label="Schließen" onClick={onClose}>
          <IconX size={15} />
        </button>
      </div>

      <div className="dt-props">
        <span className="label">Typ</span>
        <span>GitHub</span>
        <span className="label">Zugang</span>
        <span>eigene GitHub App</span>
      </div>

      {error && (
        <Alert color="red" variant="light" p="sm">
          {error}
        </Alert>
      )}

      <div>
        <Text size="sm" fw={500} mb={4}>
          Einstellung
        </Text>
        <SegmentedControl
          fullWidth
          size="xs"
          value={accessLevel}
          onChange={(value) => setAccessLevel(value as "read" | "draft")}
          data={[
            { value: "read", label: "Nur lesen" },
            { value: "draft", label: "Lesen + Entwürfe" },
          ]}
        />
        <Text size="xs" c="dimmed" mt={4}>
          {accessLevel === "read"
            ? "Die KI kann Code, Issues und Pull Requests lesen."
            : "Zusätzlich Issues anlegen, kommentieren und Entwurfs-PRs öffnen. Die App braucht dafür bei GitHub Schreibrechte."}
        </Text>
      </div>

      {mode === "manifest" ? (
        <form onSubmit={startManifest}>
          <Stack gap="sm">
            <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
            <TextInput
              label="GitHub-Organisation"
              description="Leer lassen, wenn die App zu Ihrem persönlichen Konto gehören soll."
              placeholder="z.B. acme"
              value={organization}
              onChange={(event) => setOrganization(event.currentTarget.value)}
            />
            <Text size="xs" c="dimmed">
              GitHub legt eine App mit genau diesen Rechten an (Inhalte, Issues, Pull Requests{accessLevel === "read" ? ", nur lesen" : ", lesen und schreiben"}).
              Danach installieren Sie sie und wählen die Repositories aus.
            </Text>
            <Button type="submit" loading={busy} leftSection={<IconBrandGithub size={15} />}>
              Bei GitHub anlegen
            </Button>
            <Anchor component="button" type="button" size="sm" onClick={() => setMode("manual")}>
              Vorhandene App eintragen
            </Anchor>
          </Stack>
        </form>
      ) : (
        <form onSubmit={submitManual}>
          <Stack gap="sm">
            <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
            <TextInput label="App-ID" value={appId} onChange={(event) => setAppId(event.currentTarget.value)} required inputMode="numeric" />
            <Textarea
              label="Privater Schlüssel"
              description="Die .pem-Datei aus den App-Einstellungen bei GitHub, vollständig einfügen."
              value={privateKey}
              onChange={(event) => setPrivateKey(event.currentTarget.value)}
              required
              autosize
              minRows={4}
              maxRows={8}
              styles={{ input: { fontFamily: "ui-monospace, monospace", fontSize: 11 } }}
            />
            <Button type="submit" loading={busy}>
              Prüfen und anbinden
            </Button>
            <Anchor component="button" type="button" size="sm" onClick={() => setMode("manifest")}>
              Neue App bei GitHub anlegen
            </Anchor>
          </Stack>
        </form>
      )}
    </section>
  );
}
