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
}

export interface Me {
  user: { id: string; email: string; displayName: string | null; role: Role; roleLabel: string; totpEnabled: boolean };
  mfa: boolean;
  expiresAt: string;
}

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: Role;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  hasPassword: boolean;
  totpEnabled: boolean;
  lockedUntil: string | null;
  linkExpiresAt: string | null;
}

/** Nächster Schritt nach dem Passwort. */
export type LoginStep = "done" | "totp" | "totp_setup";

export interface TotpSetupStart {
  secret: string;
  uri: string;
  qr: string;
}

export const PASSWORD_MIN_LENGTH = 12;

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

export function displayName(user: { displayName: string | null; email: string }): string {
  return user.displayName || user.email;
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}
