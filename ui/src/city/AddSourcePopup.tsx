import { Alert, Anchor, Button, Checkbox, CopyButton, Modal, NumberInput, PasswordInput, SegmentedControl, Select, Stack, Text, Textarea, TextInput, UnstyledButton } from "@mantine/core";
import { IconArrowLeft, IconBrandGithub, IconBrandGmail, IconBrandNotion, IconBrandTeams, IconCloud, IconDatabase, IconLayoutBoard, IconMail, IconPlugConnected, IconSearch, IconX } from "@tabler/icons-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError } from "../api";
import { DATABASES, DatabaseLogo, type DatabaseEngine } from "./databases";
import { InfoLabel } from "./parts";
import { ProbeForm } from "./ProbeForm";

export type SourceType = "database" | "exchange" | "github" | "gmail" | "imap" | "miro" | "nextcloud" | "notion" | "other" | "teams";
type OAuthKind = "notion" | "miro" | "teams";

/** Alle Quellen, die Data Town anbinden kann (KONZEPT.md, Abschnitt 14, „Neue Quellen“). Icons liegen in der App. */
interface SourceTypeInfo {
  type: SourceType;
  label: string;
  hint: string;
  color: string;
  icon: (size: number) => ReactNode;
  /** Weitere Suchbegriffe. */
  keywords?: string;
}

const TYPES: SourceTypeInfo[] = [
  {
    type: "database",
    label: "Datenbank",
    hint: "Tabellen und Ansichten",
    color: "#336791",
    icon: (size) => <IconDatabase size={size} stroke={1.8} />,
    keywords: `SQL Postgres Mongo ${DATABASES.map((entry) => entry.label).join(" ")}`,
  },
  { type: "exchange", label: "Exchange", hint: "Mail und Kalender vom eigenen Server", color: "#0F6CBD", icon: (size) => <IconMail size={size} stroke={1.8} /> },
  { type: "github", label: "GitHub", hint: "Code, Issues, Pull Requests", color: "#24292F", icon: (size) => <IconBrandGithub size={size} stroke={1.8} /> },
  { type: "gmail", label: "Gmail", hint: "Mail über IMAP mit App-Passwort", color: "#EA4335", icon: (size) => <IconBrandGmail size={size} stroke={1.8} /> },
  { type: "imap", label: "Mail (IMAP)", hint: "Eigener oder gehosteter Mailserver", color: "#5F6672", icon: (size) => <IconMail size={size} stroke={1.8} /> },
  { type: "teams", label: "Microsoft Teams", hint: "Kanäle und Nachrichten", color: "#5059C9", icon: (size) => <IconBrandTeams size={size} stroke={1.8} /> },
  { type: "miro", label: "Miro", hint: "Boards", color: "#E6B400", icon: (size) => <IconLayoutBoard size={size} stroke={1.8} /> },
  { type: "nextcloud", label: "Nextcloud", hint: "Dateien und Kalender", color: "#0082C9", icon: (size) => <IconCloud size={size} stroke={1.8} /> },
  { type: "notion", label: "Notion", hint: "Seiten und Datenbanken", color: "#111111", icon: (size) => <IconBrandNotion size={size} stroke={1.8} /> },
];
export const SOURCE_TYPES = [...TYPES].sort((a, b) => a.label.localeCompare(b.label, "de"));
/** Immer die letzte Kachel, auch wenn die Suche nichts findet: „Anbindung prüfen“. */
const OTHER: SourceTypeInfo = { type: "other", label: "Andere Quelle", hint: "Anbindung prüfen", color: "#5F6672", icon: (size) => <IconPlugConnected size={size} stroke={1.8} /> };

function typeInfo(type: SourceType) {
  return SOURCE_TYPES.find((entry) => entry.type === type) ?? OTHER;
}

/** Fenster „Quelle anbinden“: alle Quellen als alphabetisches Raster mit Suchfeld. */
export function SourcePickerModal({ opened, onClose, onPick }: { opened: boolean; onClose: () => void; onPick: (type: SourceType) => void }) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (opened) setQuery("");
  }, [opened]);
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? SOURCE_TYPES.filter((entry) => `${entry.label} ${entry.hint} ${entry.keywords ?? ""}`.toLowerCase().includes(needle)) : SOURCE_TYPES;
  }, [query]);
  return (
    <Modal opened={opened} onClose={onClose} title="Quelle anbinden" size="lg" centered>
      <Stack gap="md">
        <TextInput
          placeholder="Suchen, z.B. Notion"
          leftSection={<IconSearch size={14} />}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && shown.length === 1) onPick(shown[0]!.type);
          }}
          data-autofocus
          aria-label="Quelle suchen"
        />
        {!shown.length && (
          <Text size="sm" c="dimmed">
            Diese Quelle gibt es noch nicht.
          </Text>
        )}
        <div className="dt-source-grid">
          {[...shown, OTHER].map((entry) => (
            <UnstyledButton key={entry.type} className="dt-source-tile" onClick={() => onPick(entry.type)}>
              <span className="dt-source-logo" style={{ color: entry.color }} aria-hidden="true">
                {entry.icon(26)}
              </span>
              <span className="dt-source-name">{entry.label}</span>
              <span className="dt-source-hint">{entry.hint}</span>
            </UnstyledButton>
          ))}
        </div>
      </Stack>
    </Modal>
  );
}

/**
 * Assistent für die gewählte Quelle im Popup. Die Einstellung (Nur lesen oder Lesen + Entwürfe) gilt für die ganze
 * Quelle. ⚡ Ausführen wird erst danach im Quellen-Popup freigeschaltet, mit einer zweiten Person.
 * Notion, Miro und MS Teams melden sich per OAuth an. Notion und Miro gehen bis ✏️, MS Teams hat 👁 und ⚡.
 */
export function AddSourcePopup({
  type,
  onBack,
  onClose,
  onCreated,
}: {
  type: SourceType;
  onBack: () => void;
  onClose: () => void;
  onCreated: (sourceId: string) => void;
}) {
  const info = typeInfo(type);
  return (
    <section className="dt-popup source" aria-label="Quelle anbinden">
      <div className="dt-popup-head">
        <span className="dt-icon-tile" aria-hidden="true" style={{ color: info.color }}>
          {info.icon(16)}
        </span>
        <h2 className="dt-popup-title">{info.label}</h2>
        <button type="button" className="dt-close" aria-label="Schließen" onClick={onClose}>
          <IconX size={15} />
        </button>
      </div>
      <Anchor component="button" type="button" size="sm" onClick={onBack} style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", gap: 4 }}>
        <IconArrowLeft size={13} /> Andere Quelle wählen
      </Anchor>
      {type === "github" ? (
        <GitHubForm onCreated={onCreated} />
      ) : type === "imap" ? (
        <MailForm onCreated={onCreated} />
      ) : type === "gmail" ? (
        <MailForm onCreated={onCreated} gmail />
      ) : type === "exchange" ? (
        <ExchangeForm onCreated={onCreated} />
      ) : type === "database" ? (
        <DatabaseForm onCreated={onCreated} />
      ) : type === "nextcloud" ? (
        <NextcloudForm onCreated={onCreated} />
      ) : type === "other" ? (
        <ProbeForm />
      ) : (
        <OAuthForm kind={type} />
      )}
    </section>
  );
}

const OAUTH_GUIDES: Record<OAuthKind, { name: string; steps: ReactNode; idLabel: string; secretLabel: string }> = {
  notion: {
    name: "Notion",
    idLabel: "OAuth Client ID",
    secretLabel: "OAuth Client Secret",
    steps: (
      <>
        Unter <Anchor href="https://www.notion.so/profile/integrations" target="_blank" rel="noreferrer">notion.so/profile/integrations</Anchor> eine öffentliche
        Integration anlegen (Fähigkeit „Inhalte lesen“, zum Schreiben auch „Inhalte einfügen“) und die Rückleitungs-Adresse eintragen. Beim Anmelden wählen Sie die Seiten, die Data Town sehen darf.
      </>
    ),
  },
  miro: {
    name: "Miro",
    idLabel: "Client ID",
    secretLabel: "Client Secret",
    steps: (
      <>
        Unter <Anchor href="https://miro.com/app/settings/user-profile/apps" target="_blank" rel="noreferrer">Miro → Einstellungen → Apps</Anchor> eine App anlegen,
        den Scope <code>boards:read</code> wählen (zum Schreiben auch <code>boards:write</code>), „Expire user authorization token“ einschalten und die Rückleitungs-Adresse eintragen. Beim Anmelden wählen
        Sie das Team.
      </>
    ),
  },
  teams: {
    name: "Microsoft",
    idLabel: "Anwendungs-ID (Client)",
    secretLabel: "Geheimer Clientschlüssel (Wert)",
    steps: (
      <>
        Im <Anchor href="https://entra.microsoft.com" target="_blank" rel="noreferrer">Entra Admin Center</Anchor> eine App registrieren (Plattform „Web“ mit der
        Rückleitungs-Adresse), delegierte Berechtigungen <code>Team.ReadBasic.All</code>, <code>Channel.ReadBasic.All</code> und{" "}
        <code>ChannelMessage.Read.All</code>. Für die Kanalnachrichten muss ein Admin des Tenants zustimmen. Zum Senden
        zusätzlich <code>ChannelMessage.Send</code>.
      </>
    ),
  },
};

/** Notion, Miro, MS Teams: eigene OAuth-App des Kunden, danach Anmeldung beim Anbieter (KONZEPT.md, Abschnitt 5). */
function OAuthForm({ kind }: { kind: OAuthKind }) {
  const guide = OAUTH_GUIDES[kind];
  const [name, setName] = useState(typeInfo(kind).label);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [tenant, setTenant] = useState("");
  const [redirectUri, setRedirectUri] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.get<{ redirectUri: string }>("/api/admin/sources/oauth").then((result) => setRedirectUri(result.redirectUri)).catch(() => setRedirectUri(null));
  }, []);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const { url } = await api.post<{ url: string }>(`/api/admin/sources/oauth/${kind}/start`, { name, clientId, clientSecret, ...(kind === "teams" ? { tenant } : {}) });
          window.location.href = url;
        } catch (err) {
          setError(err instanceof ApiError ? err.message : String(err));
          setBusy(false);
        }
      }}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" p="sm">
            {error}
          </Alert>
        )}
        <div className="dt-props">
          <span className="label">Global</span>
          <span>Nur lesen</span>
          <span className="label">Zugang</span>
          <span>eigene OAuth-App, ein Konto</span>
        </div>
        <Text size="xs" c="dimmed">
          {guide.steps}
        </Text>
        <div>
          <Text size="sm" fw={500} mb={4}>
            Rückleitungs-Adresse
          </Text>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <code className="dt-ellipsis" style={{ flex: 1, fontSize: 11 }}>
              {redirectUri ?? "…"}
            </code>
            {redirectUri && (
              <CopyButton value={redirectUri}>
                {({ copied, copy }) => (
                  <Button size="compact-xs" variant="default" onClick={copy}>
                    {copied ? "Kopiert" : "Kopieren"}
                  </Button>
                )}
              </CopyButton>
            )}
          </div>
        </div>
        <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
        <TextInput label={guide.idLabel} value={clientId} onChange={(event) => setClientId(event.currentTarget.value)} required autoComplete="off" />
        <PasswordInput label={guide.secretLabel} value={clientSecret} onChange={(event) => setClientSecret(event.currentTarget.value)} required autoComplete="new-password" />
        {kind === "teams" && (
          <TextInput
            label="Tenant"
            description="Verzeichnis-ID (Mandant) oder Domain. Leer: jedes Arbeits- oder Schulkonto."
            placeholder="z.B. firma.onmicrosoft.com"
            value={tenant}
            onChange={(event) => setTenant(event.currentTarget.value)}
            autoComplete="off"
          />
        )}
        <Text size="xs" c="dimmed">
          Data Town sieht danach nur, was das angemeldete Konto sieht. Alles kommt zunächst gesperrt an, was die KI lesen darf, stufen Sie danach ein.
        </Text>
        <Button type="submit" loading={busy}>
          Bei {guide.name} anmelden
        </Button>
      </Stack>
    </form>
  );
}

function AccessChoice({ value, onChange, hints }: { value: "read" | "draft"; onChange: (value: "read" | "draft") => void; hints: Record<"read" | "draft", string> }) {
  return (
    <div>
      <Text size="sm" fw={500} mb={4}>
        Global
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
function MailForm({ onCreated, gmail = false }: { onCreated: (sourceId: string) => void; gmail?: boolean }) {
  const [name, setName] = useState(gmail ? "Gmail" : "Mail");
  const [host, setHost] = useState(gmail ? "imap.gmail.com" : "");
  const [security, setSecurity] = useState<"tls" | "starttls">("tls");
  const [port, setPort] = useState<number | string>(993);
  const [mode, setMode] = useState<"master" | "app_password">(gmail ? "app_password" : "master");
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
        {gmail && (
          <Text size="xs" c="dimmed">
            Gmail läuft über die Mail-Quelle mit App-Passwort pro Person: Jede Person erzeugt unter{" "}
            <Anchor href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer" size="xs">
              myaccount.google.com/apppasswords
            </Anchor>{" "}
            ein App-Passwort (dafür ist die Bestätigung in zwei Schritten nötig) und hinterlegt es danach unter „Mein Konto“.
          </Text>
        )}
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

/** Eigener Exchange-Server über EWS, mit einem Dienstkonto, das im Namen zugeordneter Postfächer liest. */
function ExchangeForm({ onCreated }: { onCreated: (sourceId: string) => void }) {
  const [name, setName] = useState("Exchange");
  const [server, setServer] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [testMailbox, setTestMailbox] = useState("");
  const { busy, error, submit } = useSubmit(onCreated);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit("/api/admin/sources/exchange", { name, server: server.trim(), user: user.trim(), password, testMailbox: testMailbox.trim() });
      }}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" p="sm">
            {error}
          </Alert>
        )}
        <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
        <TextInput
          label={<InfoLabel info="Eigener Exchange-Server ab 2013 SP1. Data Town spricht ihn über EWS an und liest Mails und Kalender, geschrieben wird nichts.">Exchange-Server</InfoLabel>}
          aria-label="Exchange-Server"
          placeholder="mail.firma.de"
          value={server}
          onChange={(event) => setServer(event.currentTarget.value)}
          required
        />
        <TextInput
          label={<InfoLabel info="Ein eigenes Konto mit der Rolle ApplicationImpersonation, begrenzt auf die Postfächer, die Data Town erreichen darf. Kein Admin-Konto.">Dienstkonto</InfoLabel>}
          aria-label="Dienstkonto"
          placeholder="FIRMA\svc-datatown"
          value={user}
          onChange={(event) => setUser(event.currentTarget.value)}
          required
          autoComplete="off"
        />
        <PasswordInput label="Passwort des Dienstkontos" value={password} onChange={(event) => setPassword(event.currentTarget.value)} required autoComplete="new-password" />
        <TextInput
          label={<InfoLabel info="Ein vorhandenes Postfach, meist Ihr eigenes. Damit prüft Data Town das Dienstkonto.">Postfach zum Prüfen</InfoLabel>}
          aria-label="Postfach zum Prüfen"
          placeholder="name@firma.de"
          value={testMailbox}
          onChange={(event) => setTestMailbox(event.currentTarget.value)}
          required
        />
        <Button type="submit" loading={busy} leftSection={<IconMail size={15} />}>
          Prüfen und anbinden
        </Button>
      </Stack>
    </form>
  );
}

/** Nutzer wie SUPABASE_ROLE auf dem Server. Die Richtlinie braucht jede Tabelle mit Zeilenschutz, sonst bleibt sie leer. */
const SUPABASE_SQL = `create role data_town_leser login password 'HIER-EIN-LANGES-PASSWORT';
grant usage on schema public to data_town_leser;

-- Für jede Tabelle, die Data Town lesen darf:
grant select on public.artikel to data_town_leser;
create policy "Data Town liest" on public.artikel
  for select to data_town_leser using (true);`;

/** Supabase: PostgreSQL über den Session-Pooler, immer verschlüsselt und mit geprüftem Zertifikat. */
function SupabaseFields({ onSubmit, busy }: { onSubmit: (input: object) => void; busy: boolean }) {
  const [name, setName] = useState("Supabase");
  const [project, setProject] = useState("");
  const [host, setHost] = useState("");
  const [password, setPassword] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({ engine: "supabase", name, project: project.trim(), host: host.trim(), password });
      }}
    >
      <Stack gap="sm">
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
            <Text size="sm" fw={500} component="div">
              <InfoLabel info="Im SQL Editor von Supabase ausführen, mit eigenem Passwort und Ihren Tabellen. Der Benutzer darf nur lesen. Die Richtlinie (policy) lässt ihn alle Zeilen der Tabelle sehen; ohne sie bleiben Tabellen mit Zeilenschutz (RLS) leer.">
                Lese-Benutzer anlegen
              </InfoLabel>
            </Text>
            <CopyButton value={SUPABASE_SQL}>
              {({ copied, copy }) => (
                <Button size="compact-xs" variant="default" onClick={copy}>
                  {copied ? "Kopiert" : "SQL kopieren"}
                </Button>
              )}
            </CopyButton>
          </div>
          <pre className="dt-sql">{SUPABASE_SQL}</pre>
        </div>
        <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
        <TextInput
          label={<InfoLabel info="In Supabase unter Project Settings → General → Project ID.">Projekt-Kennung</InfoLabel>}
          aria-label="Projekt-Kennung"
          placeholder="abcdefghijklmnopqrst"
          value={project}
          onChange={(event) => setProject(event.currentTarget.value)}
          required
          autoComplete="off"
        />
        <TextInput
          label={<InfoLabel info="In Supabase oben auf „Connect“, dann „Session pooler“: der Teil zwischen @ und :5432.">Adresse des Session-Poolers</InfoLabel>}
          aria-label="Adresse des Session-Poolers"
          placeholder="aws-0-eu-central-1.pooler.supabase.com"
          value={host}
          onChange={(event) => setHost(event.currentTarget.value)}
          required
          autoComplete="off"
        />
        <PasswordInput
          label={<InfoLabel info="Das Passwort von data_town_leser aus dem SQL oben, nicht das Datenbankpasswort des Projekts.">Passwort des Lese-Benutzers</InfoLabel>}
          aria-label="Passwort des Lese-Benutzers"
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
          required
          autoComplete="new-password"
        />
        <Button type="submit" loading={busy} leftSection={<IconDatabase size={15} />}>
          Prüfen und anbinden
        </Button>
      </Stack>
    </form>
  );
}

/** Datenbank mit einem Nutzer, der nur lesen darf. Mindestens Verschlüsselung oder Passwort muss sein. */
function DatabaseForm({ onCreated }: { onCreated: (sourceId: string) => void }) {
  const [engine, setEngine] = useState<DatabaseEngine | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [tls, setTls] = useState(true);
  const [port, setPort] = useState<number | string>("");
  const [srv, setSrv] = useState(false);
  const [database, setDatabase] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [authDatabase, setAuthDatabase] = useState("");
  const [allowSelfSigned, setAllowSelfSigned] = useState(false);
  const { busy, error, submit } = useSubmit(onCreated);
  const info = DATABASES.find((entry) => entry.engine === engine);
  const mongo = engine === "mongodb";
  const pick = (next: DatabaseEngine) => {
    const chosen = DATABASES.find((entry) => entry.engine === next)!;
    // Ein selbst eingetragener Name bleibt.
    if (!name || name === info?.label) setName(chosen.label);
    setPort(chosen.port(tls));
    setEngine(next);
  };
  const unprotected = !tls && !password;
  return (
    <Stack gap="sm">
      {error && (
        <Alert color="red" variant="light" p="sm">
          {error}
        </Alert>
      )}
      <Select
        label="Datenbank"
        placeholder="Bitte wählen"
        data={DATABASES.map((entry) => ({ value: entry.engine, label: entry.label }))}
        value={engine}
        onChange={(value) => value && pick(value as DatabaseEngine)}
        allowDeselect={false}
        leftSection={engine ? <DatabaseLogo engine={engine} size={22} /> : <IconDatabase size={15} />}
        renderOption={({ option }) => (
          <span className="dt-database-option">
            <DatabaseLogo engine={option.value as DatabaseEngine} size={28} />
            {option.label}
          </span>
        )}
        maxDropdownHeight={320}
        required
      />
      {engine === "supabase" && <SupabaseFields busy={busy} onSubmit={(input) => void submit("/api/admin/sources/database", input)} />}
      {info && engine !== "supabase" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit("/api/admin/sources/database", {
              engine,
              name,
              host: host.trim(),
              port: mongo && srv ? null : Number(port),
              database: database.trim(),
              user: user.trim(),
              password,
              tls,
              allowSelfSigned,
              ...(mongo ? { srv, authDatabase: authDatabase.trim() } : {}),
            });
          }}
        >
          <Stack gap="sm">
            <TextInput label="Name in Data Town" value={name} onChange={(event) => setName(event.currentTarget.value)} required />
            <div style={{ display: "grid", gridTemplateColumns: mongo && srv ? "1fr" : "1fr 96px", gap: 8 }}>
              <TextInput label="Server" placeholder={mongo && srv ? "cluster0.abcde.mongodb.net" : "db.firma.de"} value={host} onChange={(event) => setHost(event.currentTarget.value)} required />
              {!(mongo && srv) && <NumberInput label="Port" value={port} onChange={setPort} min={1} max={65535} hideControls required />}
            </div>
            {mongo && (
              <Checkbox
                size="xs"
                label={<InfoLabel info="Für Adressen, die mit mongodb+srv:// beginnen, z.B. bei MongoDB Atlas. Den Port nennt dann der DNS-Eintrag.">SRV-Adresse</InfoLabel>}
                checked={srv}
                onChange={(event) => setSrv(event.currentTarget.checked)}
              />
            )}
            <TextInput
              label={engine === "postgresql" ? <InfoLabel info="Alle Schemas dieser Datenbank, die der Benutzer lesen darf, erscheinen in Data Town.">Name der Datenbank</InfoLabel> : "Name der Datenbank"}
              aria-label="Name der Datenbank"
              value={database}
              onChange={(event) => setDatabase(event.currentTarget.value)}
              required
              autoComplete="off"
            />
            <TextInput
              label={<InfoLabel info="Ein eigener Benutzer für Data Town, der nur lesen darf, am besten nur die nötigen Tabellen. Darf er schreiben, wird die Quelle rot.">Benutzer</InfoLabel>}
              aria-label="Benutzer"
              value={user}
              onChange={(event) => setUser(event.currentTarget.value)}
              required={!mongo || password !== ""}
              autoComplete="off"
            />
            <PasswordInput
              label={tls ? <InfoLabel info="Kann nur bei eingeschalteter Verschlüsselung leer bleiben, wenn die Datenbank kein Passwort verlangt.">Passwort</InfoLabel> : "Passwort"}
              aria-label="Passwort"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              required={!tls}
              autoComplete="new-password"
            />
            {mongo && (
              <TextInput
                label={<InfoLabel info="Die Datenbank, in der der Benutzer angelegt ist (authSource). Leer: admin.">Anmelde-Datenbank</InfoLabel>}
                aria-label="Anmelde-Datenbank"
                placeholder="admin"
                value={authDatabase}
                onChange={(event) => setAuthDatabase(event.currentTarget.value)}
                autoComplete="off"
              />
            )}
            <Checkbox
              size="xs"
              label={<InfoLabel info="Ohne Verschlüsselung gehen alle gelesenen Daten im Klartext durchs Netz. Dann ist ein Passwort Pflicht.">Verschlüsselt verbinden (TLS)</InfoLabel>}
              checked={tls}
              onChange={(event) => {
                const next = event.currentTarget.checked;
                // Nur ClickHouse hat für TLS einen eigenen Port. Ein selbst eingetragener bleibt.
                if (port === info.port(tls)) setPort(info.port(next));
                setTls(next);
              }}
            />
            {tls && (
              <Checkbox
                size="xs"
                label={<InfoLabel info="Verschlüsselt, prüft aber nicht, ob es wirklich Ihr Server ist. Nur im eigenen Netz verwenden.">Selbst signiertes Zertifikat erlauben</InfoLabel>}
                checked={allowSelfSigned}
                onChange={(event) => setAllowSelfSigned(event.currentTarget.checked)}
              />
            )}
            {!tls && (
              <Alert color={unprotected ? "red" : "yellow"} variant="light" p="xs">
                {unprotected ? "Ohne Verschlüsselung ist ein Passwort Pflicht." : "Daten und Passwort sind unterwegs nicht geschützt."}
              </Alert>
            )}
            <Button type="submit" loading={busy} disabled={unprotected} leftSection={<IconDatabase size={15} />}>
              Prüfen und anbinden
            </Button>
          </Stack>
        </form>
      )}
    </Stack>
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
          Global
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
