import { Button, Center, Loader, Menu, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconAlertOctagon,
  IconBuildingCommunity,
  IconChecklist,
  IconFileCertificate,
  IconHistory,
  IconListDetails,
  IconLogout,
  IconScale,
  IconSearch,
  IconShieldCheck,
  IconTags,
  IconUserCircle,
  IconUsers,
  IconUsersGroup,
} from "@tabler/icons-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError, formatDateTime, type Me, type Role, type Status } from "./api";
import { EndStopModal, StartStopModal } from "./components/StopDialogs";
import { CityContext, Logo, PageHeader, useCity, useCityLoader } from "./shell";
import { CityPage } from "./pages/CityPage";
import { ClassifyPage } from "./pages/ClassifyPage";
import { AccountPage } from "./pages/AccountPage";
import { AuditPage } from "./pages/AuditPage";
import { ConsentPage, OAuthErrorPage } from "./pages/ConsentPage";
import { InvitePage } from "./pages/InvitePage";
import { LoginPage } from "./pages/LoginPage";
import { MyAuditPage } from "./pages/MyAuditPage";
import { ReportPage } from "./pages/ReportPage";
import { ResidentsPage } from "./pages/ResidentsPage";
import { RulesPage } from "./pages/RulesPage";
import { SecurityPage } from "./pages/SecurityPage";
import { SetupPage } from "./pages/SetupPage";
import { TasksPage } from "./pages/TasksPage";
import { UsersPage } from "./pages/UsersPage";
import { navigate, useLocation } from "./router";

interface Page {
  path: string;
  label: string;
  icon: ReactNode;
  roles: Role[];
  /** Seiten mit eigener Fläche (die Stadt); alle anderen scrollen in einer Seite mit Kopfzeile. */
  full?: boolean;
  render: (me: Me) => ReactNode;
}

const ALL: Role[] = ["admin", "pruefer", "mitarbeiter"];

const PAGES: Page[] = [
  { path: "/", label: "Stadtplan", icon: <IconBuildingCommunity size={15} />, roles: ALL, full: true, render: (me) => <CityPage me={me} /> },
  { path: "/einstufung", label: "Einstufung", icon: <IconTags size={15} />, roles: ["admin", "pruefer"], render: (me) => <ClassifyPage me={me} /> },
  { path: "/admin/nutzer", label: "Nutzer", icon: <IconUsers size={15} />, roles: ["admin"], render: (me) => <UsersPage me={me} /> },
  { path: "/regeln", label: "Regeln", icon: <IconScale size={15} />, roles: ["admin", "pruefer"], render: (me) => <RulesPage me={me} /> },
  { path: "/aufgaben", label: "Aufgaben", icon: <IconChecklist size={15} />, roles: ["admin", "pruefer"], render: (me) => <TasksPage me={me} /> },
  { path: "/protokoll", label: "Protokoll", icon: <IconHistory size={15} />, roles: ["admin", "pruefer"], render: () => <AuditPage /> },
  { path: "/bewohner", label: "Bewohner", icon: <IconUsersGroup size={15} />, roles: ["admin", "pruefer"], render: () => <ResidentsPage /> },
  { path: "/pruefbericht", label: "Prüfbericht", icon: <IconFileCertificate size={15} />, roles: ["admin", "pruefer"], render: () => <ReportPage /> },
  { path: "/sicherheit", label: "Sicherheit", icon: <IconShieldCheck size={15} />, roles: ["admin", "pruefer"], render: (me) => <SecurityPage me={me} /> },
  { path: "/mein-protokoll", label: "Mein Protokoll", icon: <IconListDetails size={15} />, roles: ["mitarbeiter"], render: (me) => <MyAuditPage me={me} /> },
];
const ACCOUNT: Page = { path: "/konto", label: "Mein Konto", icon: <IconUserCircle size={15} />, roles: ALL, render: (me) => <AccountPage me={me} /> };
/** Admins und Prüfer erreichen „Mein Protokoll“ über „Mein Konto“ (KONZEPT.md, Abschnitt 14). */
const MY_AUDIT: Page = { path: "/mein-protokoll", label: "Mein Protokoll", icon: <IconListDetails size={15} />, roles: ALL, render: (me) => <MyAuditPage me={me} /> };

// ---- App ------------------------------------------------------------------------------------------------------

export function App() {
  const { path } = useLocation();
  const [status, setStatus] = useState<Status | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const nextStatus = await api.get<Status>("/api/status");
      setStatus(nextStatus);
      if (!nextStatus.setupComplete) {
        setMe(null);
        return;
      }
      setMe(await api.get<Me>("/api/me"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setMe(null);
      else setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const inviteToken = path.startsWith("/einladung/") ? path.slice("/einladung/".length) : null;

  useEffect(() => {
    if (!inviteToken && path !== "/oauth/fehler") void load();
  }, [load, inviteToken, path]);

  // Einladungs- und Rücksetz-Links funktionieren ohne Anmeldung, die Fehlerseite beim Verbinden ebenso.
  if (inviteToken) return <InvitePage token={inviteToken} />;
  if (path === "/oauth/fehler") return <OAuthErrorPage />;

  if (error) {
    return (
      <Center h="100vh">
        <Text c="red">Die App ist nicht erreichbar: {error}</Text>
      </Center>
    );
  }
  if (!status || me === undefined) {
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  }
  if (!status.setupComplete) return <SetupPage version={status.version} />;
  if (!me) return <LoginPage status={status} />;
  if (path === "/oauth/freigabe") return <ConsentPage me={me} />;

  return <Shell me={me} status={status} path={path} />;
}

function Shell({ me, status, path }: { me: Me; status: Status; path: string }) {
  const cityState = useCityLoader();
  const pages = PAGES.filter((page) => page.roles.includes(me.user.role));
  const current =
    path === ACCOUNT.path ? ACCOUNT : path === MY_AUDIT.path && !pages.some((page) => page.path === path) ? MY_AUDIT : (pages.find((page) => page.path === path) ?? (path.startsWith("/admin/quellen") ? pages[0]! : pages[0]!));

  return (
    <CityContext.Provider value={cityState}>
      <div className="dt-app">
        <StopBand me={me} />
        <div className="dt-app-body">
          <Sidebar me={me} status={status} pages={pages} current={current} />
          <main className="dt-panel">
            {current.full ? (
              current.render(me)
            ) : (
              <>
                <PageHeader title={current.label} />
                <div className="dt-page">
                  <div className="dt-page-inner">{current.render(me)}</div>
                </div>
              </>
            )}
          </main>
        </div>
      </div>
    </CityContext.Provider>
  );
}

function Sidebar({ me, status, pages, current }: { me: Me; status: Status; pages: Page[]; current: Page }) {
  const { city } = useCity();
  const { search } = useLocation();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const showResidents = me.user.role !== "mitarbeiter";
  // Not-Aus für alle MCPs: nur Admins, unten im Konto-Menü; während er läuft, zeigt das rote Band „Aufheben“.
  const canStop = me.user.role === "admin" && city !== null && !city.emergency.global;
  const [stopOpen, setStopOpen] = useState(false);
  const selectedPerson = current.path === "/" ? search.get("person") : null;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const logout = async () => {
    await api.post("/api/auth/logout");
    window.location.href = "/";
  };

  const needle = query.trim().toLowerCase();
  const residents = (city?.residents ?? []).filter((resident) => !needle || `${resident.name} ${resident.email}`.toLowerCase().includes(needle));
  const sources = needle ? (city?.sources ?? []).filter((source) => source.name.toLowerCase().includes(needle)) : [];
  const name = me.user.displayName || me.user.email;
  const initials = name
    .replace(/@.*/, "")
    .split(/[\s._-]+/)
    .filter(Boolean)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

  return (
    <aside className="dt-sidebar">
      <Logo />
      {showResidents && (
        <label className="dt-search">
          <IconSearch size={14} />
          <input
            ref={searchRef}
            placeholder="Suchen"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => event.key === "Escape" && setQuery("")}
            aria-label="Bewohner und Quellen suchen"
          />
          {!query && <span className="dt-kbd">⌘K</span>}
        </label>
      )}
      <nav aria-label="Bereiche" style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        {pages.map((page) => (
          <a
            key={page.path}
            href={page.path}
            className="dt-nav"
            aria-current={page === current ? "page" : undefined}
            onClick={(event) => {
              event.preventDefault();
              navigate(page.path);
            }}
          >
            {page.icon}
            {page.label}
            {page.path === "/aufgaben" && (city?.openTasks ?? 0) > 0 && (
              <span className="dt-nav-count" aria-label={`${city!.openTasks} offen`}>
                {city!.openTasks}
              </span>
            )}
          </a>
        ))}
      </nav>

      {sources.length > 0 && (
        <>
          <span className="dt-section-label">Quellen</span>
          {sources.map((source) => (
            <button key={source.id} type="button" className="dt-resident" onClick={() => navigate(`/?quelle=${source.id}`)}>
              <span className="dt-resident-name">{source.name}</span>
            </button>
          ))}
        </>
      )}

      {showResidents && (
        <>
          <span className="dt-section-label">Bewohner</span>
          {residents.map((resident) => (
            <button
              key={resident.id}
              type="button"
              className="dt-resident"
              aria-pressed={resident.id === selectedPerson}
              onClick={() => navigate(resident.id === selectedPerson ? "/" : `/?person=${resident.id}`)}
              style={resident.active ? undefined : { opacity: 0.55 }}
            >
              <span className={`dt-avatar${resident.id === selectedPerson ? " on" : ""}`} aria-hidden="true">
                {resident.initials}
              </span>
              <span className="dt-resident-name">{resident.name}</span>
              <span className="dt-resident-role">{resident.roleLabel}</span>
            </button>
          ))}
          {city && residents.length === 0 && <span style={{ padding: "0 10px", color: "var(--dt-muted)" }}>Niemand gefunden.</span>}
        </>
      )}

      <Menu position="top-start" shadow="xl" width={220}>
        <Menu.Target>
          <button
            type="button"
            className="dt-account"
            aria-label={status.update ? `Konto, Update verfügbar: ${status.update.latestVersion}` : "Konto"}
          >
            <span className="dt-avatar dark" style={{ width: 22, height: 22, position: "relative" }} aria-hidden="true">
              {initials}
              {status.update && <span className="dt-update-dot" />}
            </span>
            <span style={{ display: "flex", flexDirection: "column", minWidth: 0, lineHeight: 1.25 }}>
              <span className="dt-ellipsis" style={{ color: "var(--dt-text)", fontWeight: 500 }}>
                {name}
              </span>
              <span style={{ fontSize: 12 }}>{me.user.roleLabel}</span>
            </span>
          </button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={<IconUserCircle size={15} />} onClick={() => navigate("/konto")}>
            Mein Konto
          </Menu.Item>
          {me.user.role !== "mitarbeiter" && (
            <Menu.Item leftSection={<IconListDetails size={15} />} onClick={() => navigate("/mein-protokoll")}>
              Mein Protokoll
            </Menu.Item>
          )}
          <Menu.Item leftSection={<IconLogout size={15} />} onClick={logout}>
            Abmelden
          </Menu.Item>
          <Menu.Divider />
          <Menu.Label>Version {status.version}</Menu.Label>
          {status.update && <UpdateHint update={status.update} />}
          {canStop && (
            <>
              <Menu.Divider />
              <Menu.Item className="dt-menu-stop" leftSection={<IconAlertOctagon size={15} />} onClick={() => setStopOpen(true)}>
                Not-Aus
              </Menu.Item>
            </>
          )}
        </Menu.Dropdown>
      </Menu>
      {canStop && <GlobalStopModal opened={stopOpen} onClose={() => setStopOpen(false)} />}
    </aside>
  );
}

// ---- Update verfügbar (KONZEPT.md, Abschnitt 12) -------------------------------------------------------------

function UpdateHint({ update }: { update: NonNullable<Status["update"]> }) {
  return (
    <div className="dt-update-hint" role="status">
      <strong>Update verfügbar: {update.latestVersion}</strong>
      <span>
        {update.managed
          ? "Der Betreiber spielt Updates ein."
          : "DATA_TOWN_VERSION erhöhen (in Coolify oder .env) und neu ausrollen, ein Backup entsteht automatisch."}
      </span>
      {update.releaseUrl && (
        <a href={update.releaseUrl} target="_blank" rel="noreferrer">
          Was ist neu?
        </a>
      )}
    </div>
  );
}

// ---- Not-Aus (KONZEPT.md, Abschnitt 11) ------------------------------------------------------------------------

/** Bestätigung für den globalen Not-Aus. Geöffnet über „Not-Aus“ unten im Konto-Menü (nur Admins). */
function GlobalStopModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const { reload } = useCity();
  const [busy, setBusy] = useState(false);
  return (
    <StartStopModal
      opened={opened}
      title="Not-Aus für alle MCPs?"
      description="Alle MCPs sind sofort gestoppt: Jeder Aufruf einer KI wird abgelehnt, laufende Aufrufe dürfen enden. Aufheben kann jeder Admin mit Begründung."
      allowRevoke
      busy={busy}
      onClose={onClose}
      onConfirm={async (reason, revokeConnections) => {
        setBusy(true);
        try {
          await api.post("/api/admin/emergency", { scope: "global", reason: reason || undefined, revokeConnections });
          notifications.show({ color: "red", message: "Not-Aus aktiv. Alle MCPs sind gestoppt." });
          onClose();
        } catch (err) {
          notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
        } finally {
          await reload();
          setBusy(false);
        }
      }}
    />
  );
}

/** Rotes Band in der ganzen App, solange der globale Not-Aus aktiv ist. */
function StopBand({ me }: { me: Me }) {
  const { city, reload } = useCity();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const stop = city?.emergency.global;
  if (!stop) return null;
  return (
    <div className="dt-stop-band" role="alert">
      <IconAlertOctagon size={16} />
      <span>
        Not-Aus aktiv seit {formatDateTime(stop.startedAt)} ({stop.startedByLabel}){stop.reason ? `: ${stop.reason}` : ""}. Alle MCPs sind gestoppt.
      </span>
      {me.user.role === "admin" && (
        <Button size="compact-sm" variant="white" color="red" onClick={() => setOpen(true)}>
          Aufheben
        </Button>
      )}
      <EndStopModal
        opened={open}
        title="Globalen Not-Aus aufheben"
        busy={busy}
        onClose={() => setOpen(false)}
        onConfirm={async (reason) => {
          setBusy(true);
          try {
            await api.post(`/api/admin/emergency/${stop.id}/end`, { reason });
            notifications.show({ color: "brand", message: "Not-Aus aufgehoben." });
            setOpen(false);
          } catch (err) {
            notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
          } finally {
            await reload();
            setBusy(false);
          }
        }}
      />
    </div>
  );
}
