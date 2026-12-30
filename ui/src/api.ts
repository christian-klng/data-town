import { globalLevelFor, type AccessMode } from "../../src/shared/access";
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
  /** Nur für angemeldete Admins und nur, wenn es eine neuere Version gibt (KONZEPT.md, Abschnitt 12). */
  update?: { latestVersion: string; releaseUrl: string; managed: boolean };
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

/** Prüfkette des Protokolls; nach der Löschfrist ab dem ersten verbliebenen Eintrag. */
export interface ChainCheck {
  ok: boolean;
  checked: number;
  brokenAtId: number | null;
  since: string | null;
  deletedThrough: string | null;
}

export interface Retention {
  days: number;
  updatedAt: string;
  updatedByLabel: string | null;
  approvedByLabel: string | null;
  withoutReviewer: boolean;
  pending: { days: number; byUserId: string | null; byLabel: string | null; at: string; reason: string | null } | null;
  lastRunAt: string | null;
  oldestEntryAt: string | null;
}

/** Datei herunterladen: per Link, damit der Browser die Antwort als Download speichert. */
export function download(path: string): void {
  const link = document.createElement("a");
  link.href = path;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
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
  /** Persönliches Postfach (und seine Ordner): gehört dieser Person. */
  /** Stufe für alle Personen mit „Wie global“. */
  globalLevel: ActionLevel | null;
  ownerUserId: string | null;
  classification: Classification;
  /** Einstufung vom Elternobjekt geerbt, nicht selbst gesetzt. */
  inherited: boolean;
  /** Vorschlag nach dem Namen (nur Admins und Prüfer), wenn strenger als die jetzige Stufe. */
  suggestion: Classification | null;
  /** Lockerer eingestuft als das Elternobjekt: Hinweis. */
  looserThanParent: boolean;
  /** Öffentlich in der Quelle, mit Begründung (nur Admins und Prüfer). null = nicht bekannt. */
  publicNote: string | null;
  missing: boolean;
  canRead: boolean;
  canWrite: boolean;
  canExecute: boolean;
  readReason: string | null;
  writeReason: string | null;
  executeReason: string | null;
  /** Admin-Ebene (nur Admins und Prüfer): Grenze des Bereichs und was sich dort einstellen lässt. */
  area: AreaView | null;
}

/** Stufe auf einer Ebene, die auch „nichts“ kennt. */
export type AreaLevel = ActionLevel | "none";

export interface AreaView {
  /** Höchste Stufe im Bereich, begrenzt durch die Quelle. null = nichts. */
  level: ActionLevel | null;
  disabledActions: string[];
  /** Eigene Einstellung (sonst geerbt vom Bereich darüber oder von der Quelle). */
  own: boolean;
  inheritedFrom: "area" | "source" | null;
  configured: AreaLevel | null;
  canRead: boolean;
  canWrite: boolean;
  canExecute: boolean;
  readReason: string | null;
  writeReason: string | null;
  executeReason: string | null;
}

export interface CatalogAction {
  id: string;
  label: string;
  level: ActionLevel;
  /** In der ganzen Quelle nicht möglich (z.B. Versionen in der Nextcloud aus), mit Grund. */
  unavailable: string | null;
  /** Nur für diese Objektarten (z.B. Kalender), null = für alle. */
  objectKinds: string[] | null;
}

/** Stufen einer Aktion: 👁 Lesen, ✏️ Schreiben (Entwurf), ⚡ Ausführen. */
export type ActionLevel = "read" | "draft" | "execute";
export const LEVEL_LABELS: Record<ActionLevel, string> = { read: "👁 Lesen", draft: "✏️ Schreiben", execute: "⚡ Ausführen" };
export const ACCESS_LABELS: Record<ActionLevel, string> = {
  read: "Nur lesen",
  draft: "Lesen + Entwürfe",
  execute: "Lesen + Entwürfe + Ausführen",
};

/** Ein aktiver Not-Aus, wie die Stadt ihn zeigt. */
export interface StopView {
  id: string;
  startedAt: string;
  startedByLabel: string;
  reason: string | null;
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
  accessLevel: ActionLevel;
  stop: StopView | null;
  permissionsUrl?: string | null;
  pendingAccessLevel?: ActionLevel | null;
  pendingAccessRequestedBy?: string | null;
  pendingAccessRequestedByLabel?: string | null;
  accessWithoutSecondPerson?: boolean;
  /** Zuständige Person (nur Admins und Prüfer sehen sie). */
  responsible?: { userId: string; label: string; active: boolean } | null;
  /** Höchste Einstellung, die der Connector kennt (Nextcloud: Lesen + Entwürfe). */
  maxAccessLevel: ActionLevel;
  /** Aktionskatalog des Connectors (für die Aktionen pro Bereich). */
  actions: CatalogAction[];
  /** Mail: Zugangsart. */
  mode: "master" | "app_password" | null;
  /** Kontozuordnung (Mail), sonst null. */
  accounts: SourceAccount[] | null;
  objects: CityObject[];
}

export interface SourceAccount {
  id: string;
  /** null = gemeinsames Postfach. */
  userId: string | null;
  userLabel: string | null;
  login: string;
  origin: "auto" | "manual";
  state: "active" | "removed";
  hasSecret: boolean;
  checkStatus: "unknown" | "ok" | "invalid" | "missing";
}

export interface MyAccount {
  sourceId: string;
  sourceName: string;
  host: string | null;
  mode: "master" | "app_password";
  login: string | null;
  removed: boolean;
  suggestedLogin: string;
  origin: "auto" | "manual" | null;
  hasSecret: boolean;
  checkStatus: "unknown" | "ok" | "invalid" | "missing";
  secretSetAt: string | null;
}

export interface Connection {
  id: string;
  mcpId: string;
  clientName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export type McpStatus = "pending" | "active" | "disabled";

export type McpTemplate = "read_only" | "read_draft" | "read_draft_execute" | "custom";

export interface WorkingHours {
  days: number[];
  start: string;
  end: string;
}

export interface McpScope {
  template: McpTemplate;
  /** Aktionen pro Quelle als "<sourceId>:<action>". */
  customActions: string[];
  /** null = alle Quellen der Person. */
  sourceIds: string[] | null;
  /** Stufe pro Bereich, gilt nach unten. Leer = alles, was die Person darf. */
  objectLevels: Record<string, AreaLevel>;
}

export interface Mcp {
  id: string;
  userId: string;
  userLabel: string;
  name: string;
  template: McpTemplate;
  templateLabel: string;
  customActions: string[];
  sourceIds: string[] | null;
  objectLevels: Record<string, AreaLevel>;
  createdBy: string | null;
  requestedBy: string | null;
  pendingChange: McpScope | null;
  pendingChangeBy: string | null;
  pendingChangeByLabel: string | null;
  pendingTemplateLabel: string | null;
  maxRecords: number | null;
  maxWritesPerHour: number | null;
  workingHours: WorkingHours | null;
  /** Nur aus diesen Adressen oder Netzen erreichbar, leer = von überall. */
  allowedNetworks: string[];
  status: McpStatus;
  createdAt: string;
  approvedAt: string | null;
  approvedByLabel: string | null;
  approvedWithoutSecondPerson: boolean;
  connections: number;
  lastUsedAt: string | null;
  url: string;
  connectionList: Connection[];
  alarmOverrides: AlarmOverrides;
  /** Automatisch durch eine Regel gesperrt. */
  autoDisabled: { rule: AlarmRuleId; ruleLabel: string; at: string } | null;
}

export interface Resident {
  id: string;
  name: string;
  email: string;
  initials: string;
  role: Role;
  roleLabel: string;
  active: boolean;
  stop: StopView | null;
  mcps: Mcp[];
}

export interface Grant {
  userId: string;
  objectId: string;
  read: boolean;
  write: boolean;
  execute: boolean;
  /** Vom Elternobjekt geerbt, nicht selbst gesetzt. */
  inherited?: boolean;
}

export interface City {
  /** address: eigene Adresse, wie Data Town sie sieht (Hilfe beim Eintragen von Netzen). */
  viewer: { id: string; role: Role; address: string };
  canEdit: boolean;
  sources: CitySource[];
  residents: Resident[];
  /** Einzelne Rechte aus Quellen mit „Angepasst“. Alle Rechte einer Person liefert personGrants. */
  grants: Grant[];
  /** Zugriff pro Person und Quelle. Fehlt ein Eintrag, gilt „Wie global“. */
  access: { userId: string; sourceId: string; mode: AccessMode }[];
  templates: Record<McpTemplate, string>;
  /** Aktionskatalog für die Vorlage „Benutzerdefiniert“. */
  catalog: { sourceId: string; kind: string; label: string; actions: { key: string; label: string; level: ActionLevel }[] }[];
  emergency: { global: StopView | null };
  /** Offene Aufgaben (Admins und Prüfer). */
  openTasks: number;
}

export interface RuleSettings {
  maxRecords: number;
  maxWritesPerHour: number;
  workingHoursEnabled: boolean;
  workingDays: number[];
  workingStart: string;
  workingEnd: string;
  timezone: string;
  updatedAt: string;
  updatedByLabel: string | null;
}

export const WEEKDAY_LABELS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"] as const;

export interface EmergencyStop {
  id: string;
  scope: "global" | "source" | "user";
  sourceId: string | null;
  userId: string | null;
  targetLabel: string | null;
  startedAt: string;
  startedByLabel: string;
  startReason: string | null;
  revokedConnections: number;
  endedAt: string | null;
  endedByLabel: string | null;
  endReason: string | null;
}

export interface EffectiveCell {
  allowed: boolean;
  blockedBy: string | null;
  blockedByLabel: string | null;
  reason: string | null;
}

export interface EffectiveRights {
  mcp: { id: string; name: string; status: McpStatus; templateLabel: string };
  stop: { scope: string } | null;
  inactive: boolean;
  objects: { objectId: string; object: string; source: string; classification: Classification; read: EffectiveCell; draft: EffectiveCell; execute: EffectiveCell }[];
  tools: { name: string; title: string; level: ActionLevel; levelLabel: string; action: string; source: string }[];
  rules: { maxRecords: number; maxWritesPerHour: number; workingHours: string[]; timezone: string; allowedNetworks: string[] };
  alarms: { rule: AlarmRuleId; label: string; enabled: boolean; override: string | null }[];
}

// ---- Alarmregeln, Benachrichtigungen, Aufgaben (M5) ------------------------------------------------------------

export type AlarmRuleId = "unusual_queries" | "personal_queries" | "failed_logins" | "source_red";
export type AlarmAction = "email" | "sms" | "task" | "lock";
export const ALARM_ACTION_LABELS: Record<AlarmAction, string> = { email: "E-Mail", sms: "SMS", task: "Aufgabe", lock: "MCPs sperren" };

export type AlarmOverride = { enabled: false } | { enabled: true; threshold: number; minimum?: number | null };
export type AlarmOverrides = Partial<Record<"unusual_queries" | "personal_queries", AlarmOverride>>;

export interface AlarmRule {
  rule: AlarmRuleId;
  label: string;
  subject: "mcp" | "user" | "source";
  enabled: boolean;
  threshold: number | null;
  minimum: number | null;
  windowMinutes: number;
  actions: AlarmAction[];
  allowedActions: AlarmAction[];
  updatedAt: string;
  updatedByLabel: string | null;
}

export interface NotificationSettings {
  email: {
    configured: boolean;
    host?: string | null;
    port?: number | null;
    security?: "tls" | "starttls" | "none" | null;
    user?: string | null;
    hasPassword?: boolean;
    fromAddress?: string | null;
    fromName?: string;
    checkedAt?: string | null;
  };
  sms: { configured: boolean; provider?: "seven" | null; sender?: string; checkedAt?: string | null };
  collectAddress: string | null;
  updatedAt?: string;
  updatedByLabel?: string | null;
}

export interface TaskMcp {
  id: string;
  name: string;
  userLabel: string;
  status: McpStatus;
  stillLocked: boolean;
}

export interface Task {
  id: string;
  /** „security_expired“ ist die Erinnerung der Sicherheits-Übersicht, sie schließt sich selbst. */
  rule: AlarmRuleId | "security_expired";
  ruleLabel: string;
  subjectType: "mcp" | "user" | "source" | "security";
  subjectId: string;
  title: string;
  details: {
    measured?: string;
    condition?: string;
    windowFrom?: string;
    windowTo?: string;
    userId?: string | null;
    userLabel?: string | null;
    mcpId?: string | null;
    mcpName?: string | null;
    sourceId?: string | null;
    sourceName?: string | null;
  };
  status: "open" | "done";
  createdAt: string;
  retriggeredAt: string[];
  doneAt: string | null;
  doneByLabel: string | null;
  doneNote: string | null;
  lockedMcps: TaskMcp[];
}

/** Stufe eines Rechts aus den Schaltern. */
export function grantLevel(grant: Pick<Grant, "read" | "write" | "execute"> | undefined): ActionLevel | null {
  if (!grant) return null;
  return grant.execute ? "execute" : grant.write ? "draft" : grant.read ? "read" : null;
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

export function accessModeOf(city: Pick<City, "access">, userId: string | null, sourceId: string): AccessMode {
  return city.access.find((entry) => entry.userId === userId && entry.sourceId === sourceId)?.mode ?? "global";
}

/** Alle Rechte einer Person nach Objekt: einzeln vergebene und die aus „Wie global“. */
export function personGrants(city: Pick<City, "sources" | "grants" | "access">, userId: string | null): Map<string, Grant> {
  const map = new Map<string, Grant>();
  if (!userId) return map;
  for (const grant of city.grants) if (grant.userId === userId) map.set(grant.objectId, grant);
  for (const source of city.sources) {
    if (accessModeOf(city, userId, source.id) !== "global") continue;
    for (const object of source.objects) {
      const level = globalLevelFor(object, object.globalLevel, userId);
      if (level) map.set(object.id, { userId, objectId: object.id, read: true, write: level !== "read", execute: level === "execute" });
    }
  }
  return map;
}
