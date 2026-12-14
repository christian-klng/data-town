import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";

/**
 * „Update verfügbar“ (KONZEPT.md, Abschnitt 12): einmal am Tag das neueste GitHub-Release des öffentlichen Repos
 * abfragen. Die App schickt dabei nichts mit, weder Version noch Kennung.
 */

export const RELEASES_URL = "https://api.github.com/repos/christian-klng/data-town/releases/latest";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

export interface LatestRelease {
  version: string;
  url: string;
}

/** Fragt GitHub nach dem neuesten Release. Nur Versionen der Form X.Y.Z zählen. */
export async function fetchLatestRelease(fetchFn: typeof fetch = fetch): Promise<LatestRelease> {
  const response = await fetchFn(RELEASES_URL, {
    headers: { accept: "application/vnd.github+json", "user-agent": "data-town" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`GitHub antwortet mit ${response.status}`);
  const body = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
  const tag = typeof body.tag_name === "string" ? body.tag_name : "";
  const match = SEMVER.exec(tag);
  if (!match) throw new Error(`Unerwartete Versionsangabe "${tag}"`);
  const url = typeof body.html_url === "string" && body.html_url.startsWith("https://github.com/") ? body.html_url : "";
  return { version: `${match[1]}.${match[2]}.${match[3]}`, url };
}

/** Ist `candidate` neuer als `current`? Ist eine von beiden keine X.Y.Z-Version (z.B. „dev“), nie. */
export function isNewer(candidate: string, current: string): boolean {
  const a = SEMVER.exec(candidate);
  const b = SEMVER.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** Worker: fragt höchstens einmal in 24 Stunden, auch über Neustarts hinweg. */
export async function checkForUpdate(deps: { sql: Sql; logger: Logger; fetch?: typeof fetch; force?: boolean }): Promise<void> {
  const { sql, logger } = deps;
  const [row] = await sql<{ checked_at: Date | null }[]>`select checked_at from update_check`;
  if (!deps.force && row?.checked_at && Date.now() - row.checked_at.getTime() < CHECK_INTERVAL_MS) return;
  try {
    const latest = await fetchLatestRelease(deps.fetch);
    await sql`
      update update_check
      set checked_at = now(), latest_version = ${latest.version}, release_url = ${latest.url}, error = null`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Das letzte bekannte Ergebnis bleibt stehen. Nächster Versuch erst morgen, GitHub soll nicht bedrängt werden.
    await sql`update update_check set checked_at = now(), error = ${message}`;
    logger.warn({ err: message }, "Abfrage „Update verfügbar“ fehlgeschlagen");
  }
}

export interface UpdateInfo {
  latestVersion: string;
  releaseUrl: string;
  managed: boolean;
}

/** Für die Oberfläche: nur wenn eine neuere Version bekannt ist. */
export async function availableUpdate(
  sql: Sql,
  config: { APP_VERSION: string; UPDATE_CHECK?: boolean; DATA_TOWN_MANAGED?: boolean },
): Promise<UpdateInfo | null> {
  if (config.UPDATE_CHECK === false) return null;
  const [row] = await sql<{ latest_version: string | null; release_url: string | null }[]>`
    select latest_version, release_url from update_check`;
  if (!row?.latest_version || !isNewer(row.latest_version, config.APP_VERSION)) return null;
  return { latestVersion: row.latest_version, releaseUrl: row.release_url ?? "", managed: config.DATA_TOWN_MANAGED === true };
}
