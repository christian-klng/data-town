import { RECONNECT_HINT } from "../access/oauth.js";
import { AccessError, UserFacingError, type ConnectorContext, type HealthCheck } from "./types.js";
import { replaceTags } from "./html.js";

/** API-Aufrufe der OAuth-Connectors (Notion, Miro, MS Teams): Token aus dem Zugangs-Modul, Fehler auf Deutsch. */

const TIMEOUT_MS = 20_000;

export async function bearerJson<T>(
  ctx: ConnectorContext,
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; forbidden?: string; notFound?: string; invalid?: (detail: string) => string } = {},
): Promise<T> {
  const token = await ctx.credentials.accessToken!();
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Der Anbieter ist nicht erreichbar (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (response.ok) return (await response.json()) as T;
  const detail = await response.text().catch(() => "");
  if (response.status === 400 && init.invalid) throw new UserFacingError(init.invalid(detail));
  if (response.status === 401) throw new AccessError(`Der Anbieter lehnt den Zugang ab. ${RECONNECT_HINT}`);
  if (response.status === 403) throw new UserFacingError(init.forbidden ?? "Der Anbieter verweigert diesen Zugriff.");
  if (response.status === 404) throw new UserFacingError(init.notFound ?? "Beim Anbieter nicht gefunden.");
  if (response.status === 429) throw new UserFacingError("Der Anbieter bremst gerade (zu viele Anfragen). Bitte gleich noch einmal versuchen.");
  throw new Error(`Der Anbieter antwortet mit HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}.`);
}

/** HTML (Miro, Teams) als schlichter Text. */
export function htmlToText(html: string): string {
  return replaceTags(html, (tag) => (/^<(br\s*\/?|\/(p|div|li|h[1-6]))>$/i.test(tag) ? "\n" : ""))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Text der KI für HTML-Felder (Miro, Teams): Auszeichnungen, auch Erwähnungen, bleiben sichtbarer Text. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Objektnamen sind Pfade („Eltern/Kind“). Ein Schrägstrich im Titel wird deshalb ersetzt. */
export function nameSegment(title: string): string {
  const clean = title.replace(/\//g, "-").replace(/\s+/g, " ").trim();
  return clean || "Ohne Titel";
}

/** Eindeutige Namen: Gleiche Namen bekommen den Anfang der Kennung angehängt. */
export function uniqueName(name: string, id: string, taken: Set<string>): string {
  let result = name;
  if (taken.has(result.toLowerCase())) result = `${name} (${id.replace(/-/g, "").slice(0, 6)})`;
  taken.add(result.toLowerCase());
  return result;
}

/** Hinweis im Zustand: Tokens erneuert data-town selbst. */
export const TOKEN_CHECK: HealthCheck = {
  id: "expiry",
  label: "Ablauf",
  status: "green",
  message: "Data Town erneuert das Token selbst. Wird die Anmeldung widerrufen, wird die Quelle rot mit „Neu verbinden“.",
};
