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
  delete: <T>(path: string) => request<T>("DELETE", path),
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
  category: "login" | "admin" | "mcp" | "system";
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

// ---- Stadt ---------------------------------------------------------------------------------------------------

export type Classification = "unclassified" | "public" | "internal" | "personal" | "blocked";
export const CLASSIFICATIONS: Classification[] = ["unclassified", "public", "internal", "personal", "blocked"];
export const CLASSIFICATION_LABELS: Record<Classification, string> = {
  unclassified: "Nicht eingestuft",
  public: "Öffentlich",
  internal: "Intern",
  personal: "Personenbezogen",
  blocked: "Gesperrt",
};
export const CLASSIFICATION_HINTS: Record<Classification, string> = {
  unclassified: "neu, für die KI gesperrt",
  public: "darf jeder sehen",
  internal: "normale Firmendaten",
  personal: "vergebbar, überall markiert",
  blocked: "für die KI unsichtbar",
};
export const RELEASABLE: Classification[] = ["public", "internal", "personal"];

export type Health = "green" | "yellow" | "red" | "unknown";

export interface HealthCheck {
  id: string;
  label: string;
  status: "green" | "yellow" | "red";
  message: string;
}

export interface CityObject {
  id: string;
  name: string;
  kind: string;
  parentId: string | null;
  classification: Classification;
  missing: boolean;
  canRead: boolean;
  canWrite: boolean;
}

export interface CitySource {
  id: string;
  kind: string;
  name: string;
  connection: string;
  health: Health;
  healthChecks?: HealthCheck[];
  healthCheckedAt?: string | null;
  lastSyncAt?: string | null;
  lastSyncError?: string | null;
  unclassifiedCount?: number;
  missingCount?: number;
  installUrl?: string | null;
  objects: CityObject[];
}

export interface Connection {
  id: string;
  mcpId: string;
  clientName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export type McpStatus = "pending" | "active" | "disabled";

export interface Mcp {
  id: string;
  userId: string;
  userLabel: string;
  name: string;
  template: string;
  templateLabel: string;
  status: McpStatus;
  createdAt: string;
  approvedAt: string | null;
  approvedByLabel: string | null;
  approvedWithoutSecondPerson: boolean;
  connections: number;
  lastUsedAt: string | null;
  url: string;
  connectionList: Connection[];
}

export interface Resident {
  id: string;
  name: string;
  email: string;
  initials: string;
  role: Role;
  roleLabel: string;
  active: boolean;
  mcps: Mcp[];
}

export interface Grant {
  userId: string;
  objectId: string;
  read: boolean;
  write: boolean;
  grantedAt: string;
  grantedByLabel: string | null;
  selfGranted: boolean;
}

export interface City {
  viewer: { id: string; role: Role };
  canEdit: boolean;
  sources: CitySource[];
  residents: Resident[];
  grants: Grant[];
  templates: Record<string, string>;
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return "nie";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "gerade eben";
  if (minutes < 60) return `vor ${minutes} Min.`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `vor ${hours} Std.`;
  return formatDateTime(iso);
}
