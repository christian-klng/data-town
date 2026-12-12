/** Schmale Hülle um fetch: JSON rein, JSON raus, Fehler mit verständlicher Meldung. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      typeof data.error === "string" ? data.error : "error",
      typeof data.message === "string" ? data.message : `Fehler ${response.status}`,
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
};

// ---- Typen der Schnittstellen ----------------------------------------------------------------------------

export type Role = "admin" | "pruefer" | "mitarbeiter";

export const ROLE_LABELS: Record<Role, string> = {
  admin: "Admin",
  pruefer: "Prüfer",
  mitarbeiter: "Mitarbeiter",
};

export interface Status {
  version: string;
  setupComplete: boolean;
  idpName: string | null;
}

export interface Me {
  user: { id: string; email: string | null; displayName: string | null; role: Role; roleLabel: string };
  mfa: boolean;
  expiresAt: string;
}

export interface User {
  id: string;
  email: string | null;
  displayName: string | null;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface IdpSettings {
  displayName: string;
  issuer: string;
  clientId: string;
  scopes: string;
  requireAdminMfa: boolean;
  hasClientSecret: boolean;
}

export interface AuditEntry {
  id: number;
  at: string;
  category: "login" | "admin" | "system";
  action: string;
  actorUserId: string | null;
  actorLabel: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown>;
}

/** Fehlercodes aus der Weiterleitung nach dem Login (…?error=…). */
export const LOGIN_ERRORS: Record<string, string> = {
  state_invalid: "Die Anmeldung ist abgelaufen oder wurde unterbrochen. Bitte erneut versuchen.",
  idp_error: "Der Login-Dienst hat die Anmeldung abgelehnt oder nicht korrekt beantwortet.",
  idp_unreachable: "Der Login-Dienst ist nicht erreichbar.",
  idp_missing: "Es ist noch kein Login-Dienst eingerichtet.",
  inactive: "Ihr Zugang ist deaktiviert. Bitte wenden Sie sich an einen Admin.",
  mfa_required:
    "Admins brauchen eine Anmeldung mit zweitem Faktor. Der Login-Dienst hat keinen zweiten Faktor bestätigt.",
  setup_open: "Die Einrichtung ist noch nicht abgeschlossen.",
  setup_done: "Die Einrichtung ist bereits abgeschlossen. Bitte normal anmelden.",
  setup_session: "Die Einrichtungssitzung ist abgelaufen. Bitte den Einrichtungscode erneut eingeben.",
};

export function displayName(user: { displayName: string | null; email: string | null }): string {
  return user.displayName || user.email || "Unbekannt";
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}
