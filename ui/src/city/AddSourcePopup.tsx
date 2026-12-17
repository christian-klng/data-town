import { Alert, Anchor, Button, Checkbox, NumberInput, PasswordInput, SegmentedControl, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { IconBrandGithub, IconCloud, IconMail, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { api, ApiError } from "../api";

type Kind = "github" | "imap" | "nextcloud";

/**
 * Assistent „Quelle anbinden“ im Popup: GitHub, Mail (IMAP) oder Nextcloud.
 * Die Einstellung (Nur lesen oder Lesen + Entwürfe) gilt für die ganze Quelle.
 * ⚡ Ausführen wird erst danach im Quellen-Popup freigeschaltet, mit einer zweiten Person.
 */
export function AddSourcePopup({ onClose, onCreated }: { onClose: () => void; onCreated: (sourceId: string) => void }) {
  const [kind, setKind] = useState<Kind>("github");
  const icon = kind === "github" ? <IconBrandGithub size={16} stroke={1.8} /> : kind === "imap" ? <IconMail size={16} stroke={1.8} /> : <IconCloud size={16} stroke={1.8} />;
  return (
    <section className="dt-popup source" aria-label="Quelle anbinden">
      <div className="dt-popup-head">
        <span className="dt-icon-tile" aria-hidden="true">
          {icon}
        </span>
        <h2 className="dt-popup-title">Quelle anbinden</h2>
        <button type="button" className="dt-close" aria-label="Schließen" onClick={onClose}>
          <IconX size={15} />
        </button>
      </div>
      <SegmentedControl
        fullWidth
        size="xs"
        aria-label="Typ der Quelle"
        value={kind}
        onChange={(value) => setKind(value as Kind)}
        data={[
          { value: "github", label: "GitHub" },
          { value: "imap", label: "Mail" },
          { value: "nextcloud", label: "Nextcloud" },
        ]}
      />
      {kind === "github" ? <GitHubForm onCreated={onCreated} /> : kind === "imap" ? <MailForm onCreated={onCreated} /> : <NextcloudForm onCreated={onCreated} />}
    </section>
  );
}

function AccessChoice({ value, onChange, hints }: { value: "read" | "draft"; onChange: (value: "read" | "draft") => void; hints: Record<"read" | "draft", string> }) {
  return (
    <div>
      <Text size="sm" fw={500} mb={4}>
        Einstellung
      </Text>
      <SegmentedControl
        fullWidth
        size="xs"
        value={value}
        onChange={(next) => onChange(next as "read" | "draft")}
        data={[
          { value: "read", label: "Nur lesen" },
          { value: "draft", label: "Lesen + Entwürfe" },
        ]}
      />
      <Text size="xs" c="dimmed" mt={4}>
        {hints[value]}
      </Text>
    </div>
  );
}

function useSubmit(onCreated: (sourceId: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    try {
      const { source } = await api.post<{ source: { id: string } }>(path, body);
      onCreated(source.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

/**
 * Mail über IMAP. Zugang A: Master-User (sieht jedes Postfach, data-town nutzt nur zugeordnete).
 * Zugang C: App-Passwort pro Person, das jede Person selbst unter „Mein Konto“ hinterlegt.
 */
function MailForm({ onCreated }: { onCreated: (sourceId: string) => void }) {
  const [name, setName] = useState("Mail");
  const [host, setHost] = useState("");
  const [security, setSecurity] = useState<"tls" | "starttls">("tls");
  const [port, setPort] = useState<number | string>(993);
  const [mode, setMode] = useState<"master" | "app_password">("master");
  const [masterUser, setMasterUser] = useState("");
  const [masterPassword, setMasterPassword] = useState("");
  const [separator, setSeparator] = useState(false);
  const [testMailbox, setTestMailbox] = useState("");
  const [allowSelfSigned, setAllowSelfSigned] = useState(false);
  const [accessLevel, setAccessLevel] = useState<"read" | "draft">("read");
  const { busy, error, submit } = useSubmit(onCreated);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit("/api/admin/sources/imap", {
          name,
          host: host.trim(),
          port: Number(port),
          security,
          mode,
          allowSelfSigned,
          accessLevel,
          ...(mode === "master" ? { masterUser, masterPassword, masterLogin: separator ? "separator" : "authzid", testMailbox: testMailbox.trim() } : {}),
        });
      }}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" p="sm">
            {error}
          </Alert>
        )}
        <AccessChoice
          value={accessLevel}
          onChange={setAccessLevel}
          hints={{
            read: "Die KI kann Mails suchen und lesen.",
            draft: "Zusätzlich Entwürfe im Entwürfe-Ordner ablegen, markieren und verschieben. Gesendet wird nie.",
          }}
        />
        <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
        <div style={{ display: "grid", gridTemplateColumns: "1fr 96px", gap: 8 }}>
          <TextInput label="IMAP-Server" placeholder="mail.firma.de" value={host} onChange={(event) => setHost(event.currentTarget.value)} required />
          <NumberInput label="Port" value={port} onChange={setPort} min={1} max={65535} hideControls required />
        </div>
        <SegmentedControl
          fullWidth
          size="xs"
          aria-label="Verschlüsselung"
          value={security}
          onChange={(value) => {
            setSecurity(value as "tls" | "starttls");
            setPort(value === "tls" ? 993 : 143);
          }}
          data={[
            { value: "tls", label: "TLS (993)" },
            { value: "starttls", label: "STARTTLS (143)" },
          ]}
        />
        <div>
          <Text size="sm" fw={500} mb={4}>
            Zugang
          </Text>
          <SegmentedControl
            fullWidth
            size="xs"
            value={mode}
            onChange={(value) => setMode(value as "master" | "app_password")}
            data={[
              { value: "master", label: "Master-User" },
              { value: "app_password", label: "App-Passwort pro Person" },
            ]}
          />
          <Text size="xs" c="dimmed" mt={4}>
            {mode === "master"
              ? "Ein Master-User des Mailservers. Data Town öffnet damit nur Postfächer, die einer Person oder als gemeinsames Postfach zugeordnet sind."
              : "Jede Person hinterlegt ihr App-Passwort selbst unter „Mein Konto“. Gemeinsame Postfächer tragen Sie danach mit Passwort ein."}
          </Text>
        </div>
        {mode === "master" && (
          <>
            <TextInput label="Master-User" value={masterUser} onChange={(event) => setMasterUser(event.currentTarget.value)} required autoComplete="off" />
            <PasswordInput label="Passwort des Master-Users" value={masterPassword} onChange={(event) => setMasterPassword(event.currentTarget.value)} required autoComplete="new-password" />
            <TextInput
              label="Postfach zum Prüfen"
              description="Ein vorhandenes Postfach, meist Ihr eigenes. Damit prüft Data Town den Master-User."
              placeholder="name@firma.de"
              value={testMailbox}
              onChange={(event) => setTestMailbox(event.currentTarget.value)}
              required
            />
            <Checkbox size="xs" label="Dovecot-Form „postfach*master“ statt AUTHENTICATE PLAIN" checked={separator} onChange={(event) => setSeparator(event.currentTarget.checked)} />
          </>
        )}
        <Checkbox
          size="xs"
          label="Selbst signiertes Zertifikat erlauben (nur Testserver)"
          checked={allowSelfSigned}
          onChange={(event) => setAllowSelfSigned(event.currentTarget.checked)}
        />
        <Button type="submit" loading={busy} leftSection={<IconMail size={15} />}>
          Prüfen und anbinden
        </Button>
      </Stack>
    </form>
  );
}

/** Nextcloud mit einem Konto und App-Passwort. Alle Ordner des Kontos kommen als ⬜; geschrieben wird in Ordnern mit ✏️, nie überschreibend. */
function NextcloudForm({ onCreated }: { onCreated: (sourceId: string) => void }) {
  const [name, setName] = useState("Nextcloud");
  const [url, setUrl] = useState("");
  const [user, setUser] = useState("");
  const [appPassword, setAppPassword] = useState("");
  const [accessLevel, setAccessLevel] = useState<"read" | "draft">("read");
  const { busy, error, submit } = useSubmit(onCreated);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit("/api/admin/sources/nextcloud", { name, url: url.trim(), user: user.trim(), appPassword, accessLevel });
      }}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" p="sm">
            {error}
          </Alert>
        )}
        <AccessChoice
          value={accessLevel}
          onChange={setAccessLevel}
          hints={{
            read: "Die KI kann freigegebene Ordner auflisten, Dateien suchen und lesen.",
            draft: "Zusätzlich neue Dateien in Ordnern anlegen, in denen Schreiben erlaubt ist. Überschrieben wird nie.",
          }}
        />
        <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
        <TextInput label="Adresse" placeholder="https://cloud.firma.de" value={url} onChange={(event) => setUrl(event.currentTarget.value)} required />
        <TextInput
          label="Nextcloud-Konto"
          description="Anmeldename oder E-Mail eines Kontos ohne Admin-Rechte. Alle Ordner, die es sieht (eigene und geteilte), erscheinen in Data Town zunächst gesperrt. Was die KI lesen darf, stufst du danach ein."
          placeholder="z. B. datatown"
          value={user}
          onChange={(event) => setUser(event.currentTarget.value)}
          required
          autoComplete="off"
        />
        <PasswordInput
          label="App-Passwort"
          description="Als dieses Konto in der Nextcloud anmelden und unter Persönliche Einstellungen → Sicherheit ein App-Passwort erzeugen."
          value={appPassword}
          onChange={(event) => setAppPassword(event.currentTarget.value)}
          required
          autoComplete="new-password"
        />
        <Button type="submit" loading={busy} leftSection={<IconCloud size={15} />}>
          Prüfen und anbinden
        </Button>
      </Stack>
    </form>
  );
}

/**
 * GitHub. Die Einstellung bestimmt die Rechte, die die App bei GitHub verlangt.
 * Weg 1: App per Manifest bei GitHub anlegen lassen (GitHub leitet danach zurück, dann App installieren).
 * Weg 2: Eine vorhandene App mit App-ID und privatem Schlüssel eintragen.
 */
function GitHubForm({ onCreated }: { onCreated: (sourceId: string) => void }) {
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
    <>
      <div className="dt-props">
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
    </>
  );
}
