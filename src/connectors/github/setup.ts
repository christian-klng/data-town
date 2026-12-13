import type { ActionLevel } from "../types.js";
import { appJwt, DEFAULT_API_URL, permissionsFor } from "./api.js";

/**
 * Einrichtung einer GitHub App für eine Instanz.
 *
 * Empfohlen ist das Manifest-Verfahren: data-town schickt den Admin mit einer fertigen App-Beschreibung
 * (Name, Rechte passend zur Einstellung der Quelle, keine Webhooks) zu GitHub. GitHub legt die App an und leitet zurück; data-town tauscht
 * den Code gegen App-ID und privaten Schlüssel. Danach installiert der Admin die App und wählt die Repos aus.
 *
 * Alternativ trägt der Admin App-ID und privaten Schlüssel einer selbst angelegten App ein.
 */

export const GITHUB_WEB_URL = "https://github.com";

export interface GitHubAppInfo {
  appId: string;
  slug: string;
  name: string;
  htmlUrl: string;
  owner: string;
  /** "Organization" oder "User": bestimmt die Adresse der App-Einstellungen bei GitHub. */
  ownerType: string | null;
}

/** App-Beschreibung für GitHub. Der Name muss bei GitHub eindeutig sein (höchstens 34 Zeichen). */
export function buildManifest(input: { baseUrl: string; appName: string; sourceId: string; accessLevel?: ActionLevel }) {
  const level = input.accessLevel ?? "read";
  return {
    name: input.appName.slice(0, 34),
    url: input.baseUrl,
    description:
      level === "read"
        ? "data-town: kontrollierter Lesezugriff für KI-Werkzeuge (MCP)."
        : "data-town: kontrollierter Zugriff für KI-Werkzeuge (MCP), mit Entwürfen.",
    redirect_url: `${input.baseUrl}/api/sources/github/manifest-callback`,
    // Nach der Installation führt GitHub den Admin hierher zurück; die Oberfläche synchronisiert dann.
    setup_url: `${input.baseUrl}/admin/quellen/${input.sourceId}`,
    setup_on_update: true,
    public: false,
    default_permissions: permissionsFor(level),
    default_events: [],
  };
}

/** Adresse, an die das Formular mit dem Manifest geschickt wird: Organisation (empfohlen) oder persönliches Konto. */
export function manifestFormAction(organization: string | null, state: string): string {
  const path = organization
    ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new`
    : "/settings/apps/new";
  return `${GITHUB_WEB_URL}${path}?state=${encodeURIComponent(state)}`;
}

interface GhApp {
  id: number;
  slug: string;
  name: string;
  html_url: string;
  owner: { login: string; type?: string } | null;
  pem?: string;
}

function toInfo(app: GhApp): GitHubAppInfo {
  return {
    appId: String(app.id),
    slug: app.slug,
    name: app.name,
    htmlUrl: app.html_url,
    owner: app.owner?.login ?? "",
    ownerType: app.owner?.type ?? null,
  };
}

/** Tauscht den Code aus der Rückleitung gegen die App mit privatem Schlüssel. Der Code gilt eine Stunde und einmal. */
export async function exchangeManifestCode(
  fetchFn: typeof fetch,
  code: string,
  apiUrl = DEFAULT_API_URL,
): Promise<GitHubAppInfo & { privateKey: string }> {
  const response = await fetchFn(`${apiUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "user-agent": "data-town" },
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => null)) as (GhApp & { message?: string }) | null;
  if (!response.ok || !data?.pem) {
    throw new Error(`GitHub hat die App nicht übergeben: ${data?.message ?? `HTTP ${response.status}`}`);
  }
  return { ...toInfo(data), privateKey: data.pem };
}

/** Prüft selbst eingetragene Zugangsdaten und liefert die Angaben zur App. */
export async function verifyAppCredentials(
  fetchFn: typeof fetch,
  appId: string,
  privateKey: string,
  apiUrl = DEFAULT_API_URL,
): Promise<GitHubAppInfo> {
  const response = await fetchFn(`${apiUrl}/app`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${appJwt(appId, privateKey)}`,
      "user-agent": "data-town",
    },
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => null)) as (GhApp & { message?: string }) | null;
  if (!response.ok || !data) {
    throw new Error(`GitHub lehnt die Zugangsdaten ab: ${data?.message ?? `HTTP ${response.status}`}`);
  }
  return toInfo(data);
}

/** Seite bei GitHub, auf der der Besitzer die Rechte der App ändert. */
export function appPermissionsUrl(config: { slug?: string; owner?: string; ownerType?: string | null }): string | null {
  if (!config.slug) return null;
  return config.ownerType === "Organization" && config.owner
    ? `${GITHUB_WEB_URL}/organizations/${encodeURIComponent(config.owner)}/settings/apps/${config.slug}/permissions`
    : `${GITHUB_WEB_URL}/settings/apps/${config.slug}/permissions`;
}
