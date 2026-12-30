import type { ZodRawShape } from "zod";
import type { Logger } from "../logger.js";

/**
 * Connector-Schnittstelle. Jede Datenquelle (GitHub, Mail, Nextcloud, Notion …) ist ein fest eingebautes Modul
 * unter src/connectors/<name>, das diese Schnittstelle erfüllt. Siehe KONZEPT.md, Abschnitt 5.
 *
 * Ein Connector liefert:
 * 1. den Zugang (Einrichtung läuft über eigene Routen, die Zugangsdaten verwahrt das Zugangs-Modul),
 * 2. eine Gesundheitsprüfung,
 * 3. einen Aktionskatalog mit Stufen 👁 ✏️ ⚡ und den Werkzeugen, die der KI angeboten werden,
 * 4. die Struktur (Objekte) für Synchronisierung und Einstufung,
 * 5. Inhalte im einheitlichen Dokument-Format.
 *
 * Rechte, Einstufung, Filtern und Log sind NICHT Sache des Connectors, das erledigt die Pipeline in src/mcp.
 */

export type SourceKind = "github" | "imap" | "exchange" | "nextcloud" | "notion" | "miro" | "teams" | "database";

/** Einstufung eines Objekts (KONZEPT.md, Abschnitt 7). */
export type Classification = "unclassified" | "public" | "internal" | "personal" | "blocked";
export const CLASSIFICATIONS: readonly Classification[] = ["unclassified", "public", "internal", "personal", "blocked"];
/** Nur diese Stufen dürfen MCPs sehen. ⬜ und 🔴 sind für die KI unsichtbar. */
export const RELEASABLE: readonly Classification[] = ["public", "internal", "personal"];

/** Wie streng eine Stufe ist: höher = strenger. Für die Warnung „lockerer als der Elternordner“. */
export const STRICTNESS: Record<Classification, number> = { public: 1, internal: 2, personal: 3, blocked: 4, unclassified: 5 };

export const CLASSIFICATION_LABELS: Record<Classification, string> = {
  unclassified: "⬜ Nicht eingestuft",
  public: "🟢 Öffentlich",
  internal: "⚪ Intern",
  personal: "🟡 Personenbezogen",
  blocked: "🔴 Gesperrt",
};

/** 👁 Lesen · ✏️ Entwurf · ⚡ Ausführen (standardmäßig gesperrt, pro Quelle freischaltbar). */
export type ActionLevel = "read" | "draft" | "execute";
export const ACTION_LEVELS: readonly ActionLevel[] = ["read", "draft", "execute"];
export const LEVEL_RANK: Record<ActionLevel, number> = { read: 1, draft: 2, execute: 3 };
export const LEVEL_LABELS: Record<ActionLevel, string> = { read: "👁 Lesen", draft: "✏️ Schreiben", execute: "⚡ Ausführen" };

/** Lässt eine Höchststufe (z.B. die Einstellung der Quelle) die Stufe einer Aktion zu? */
export function levelAllows(max: ActionLevel, level: ActionLevel): boolean {
  return LEVEL_RANK[level] <= LEVEL_RANK[max];
}

export type HealthStatus = "green" | "yellow" | "red";

export interface HealthCheck {
  id: string;
  label: string;
  status: HealthStatus;
  message: string;
  /**
   * Aktionen, die wegen dieser Prüfung in der ganzen Quelle „nicht möglich“ sind (z.B. „Datei bearbeiten“, wenn in
   * der Nextcloud Versionen aus sind). Grund ist `reason`, sonst `message`.
   */
  disables?: string[];
  reason?: string;
}

/**
 * Änderung der Struktur durch ein Werkzeug (z.B. Ordner verschoben). Die Pipeline zieht die Objekte sofort nach,
 * damit Pfade und Rechte bis zur nächsten Synchronisierung stimmen.
 * - move: Pfad und Elternobjekt ändern sich, ein verschobenes Objekt behält seine Einstufung als eigene,
 * - rename: nur der Pfad ändert sich,
 * - delete: das Objekt und alles darunter gilt als verschwunden.
 */
export type StructureChange = { kind: "move" | "rename"; from: string; to: string } | { kind: "delete"; path: string };

/** Eine angebundene Quelle, wie der Connector sie sieht. */
export interface SourceInfo {
  id: string;
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
  /** Globale Ebene: was die Quelle hergibt (Nur lesen, + Entwürfe, + Ausführen). */
  accessLevel: ActionLevel;
}

/** Ein eingestuftes Objekt (Repo, Ordner …), wie es in der Datenbank steht. */
export interface SourceObject {
  id: string;
  sourceId: string;
  externalId: string;
  kind: string;
  name: string;
  metadata: Record<string, unknown>;
  classification: Classification;
  missingSince: string | null;
  /** Elternobjekt (Postfach → Ordner), null bei obersten Objekten. */
  parentId?: string | null;
  /** Person, deren Postfach das ist (Kontozuordnung). Sagt nichts darüber, wer Rechte darauf hat. */
  ownerUserId?: string | null;
}

/** Ein Objekt, wie die Synchronisierung es in der Quelle vorfindet. */
export interface DiscoveredObject {
  externalId: string;
  kind: string;
  name: string;
  metadata: Record<string, unknown>;
  /** Externe Kennung des Elternobjekts. Neue Kinder erben dessen Stufe. */
  parentExternalId?: string;
  /**
   * Ist das Objekt schon bekannt, aber nie eingestuft, erbt es vom Elternobjekt wie ein neues (Miro-Boards, die einen
   * Bereich bekommen). Eine eigene Stufe bleibt.
   */
  inheritIfUnclassified?: boolean;
  /** Person, deren Postfach das ist, auch an seinen Ordnern (Kontozuordnung). */
  ownerUserId?: string | null;
}

/** Konto einer Person (oder gemeinsames Konto) in einer Quelle, aus der Kontozuordnung. */
export interface SourceAccount {
  id: string;
  /** null = gemeinsames Konto (z.B. info@). */
  userId: string | null;
  login: string;
  hasSecret: boolean;
}

/** Zugriff auf die Kontozuordnung der Quelle (z.B. Postfächer bei Mail). */
export interface AccountAccess {
  /** Aktive Konten der Quelle. */
  list(): Promise<SourceAccount[]>;
  /** Geheimnis des Kontos (Zugangsart C), entschlüsselt. null, wenn keines hinterlegt ist. */
  secret(accountId: string): Promise<string | null>;
  /** Ergebnis einer Anmeldung festhalten (für Zustand und „Mein Konto“). */
  report(accountId: string, status: "ok" | "invalid" | "missing", message: string | null): Promise<void>;
}

/** Zugriff auf die Zugangsdaten der Quelle (Zugangs-Modul, src/access). */
export interface CredentialAccess {
  get<T>(): Promise<T>;
  /** Kurzlebige Tokens zwischenspeichern und bei Bedarf erneuern. */
  cached(key: string, fetcher: () => Promise<{ value: string; expiresAt: Date }>): Promise<string>;
  /** Nur bei OAuth-Quellen: gültiges Access-Token, vorher erneuert, wenn es bald abläuft (wirft AccessError). */
  accessToken?(): Promise<string>;
}

/**
 * Anmeldung per OAuth beim Anbieter (KONZEPT.md, Abschnitt 5, „Zugangs-Modul“). Der Kunde registriert die OAuth-App
 * selbst, data-town führt den Ablauf mit Code (und PKCE, wo der Anbieter es kann) und erneuert die Tokens.
 */
export interface OAuthProvider {
  /** Anmeldeseite beim Anbieter. `config` ist die Konfiguration der Quelle (z.B. Tenant bei Microsoft). */
  authorizeUrl(config: Record<string, unknown>): string;
  tokenUrl(config: Record<string, unknown>): string;
  /** Scopes für die Anmeldeseite. Leer: Der Anbieter nimmt die Scopes aus den Einstellungen der App. */
  scopes: string[];
  /**
   * Zusätzliche Scopes fürs Schreiben. Verlangt werden sie erst, wenn die Quelle beim (Neu-)Verbinden mindestens auf
   * dieser Stufe steht: Eine lesende Quelle bekommt kein Token, das schreiben kann.
   */
  writeScopes?: { level: ActionLevel; scopes: string[] };
  /** Weitere feste Parameter der Anmeldeseite (z.B. owner=user bei Notion). */
  authorizeParams?: Record<string, string>;
  /** Client-ID und Secret als HTTP Basic (Notion) oder im Formular. */
  clientAuth: "basic" | "body";
  /** Token-Anfrage als JSON (Notion) oder als Formular (Standard). */
  tokenFormat?: "form" | "json";
  pkce?: boolean;
  /** Nach der Anmeldung: Angaben zum Konto für die Konfiguration der Quelle (z.B. Name des Workspace). */
  describe(fetcher: typeof fetch, accessToken: string, token: Record<string, unknown>): Promise<{ account: string } & Record<string, unknown>>;
}

export interface ConnectorContext {
  source: SourceInfo;
  credentials: CredentialAccess;
  fetch: typeof fetch;
  logger: Logger;
  /** Wer über welchen MCP handelt. Für die Kennzeichnung geschriebener Inhalte („erstellt für …“). */
  actor?: { label: string; mcp: string };
  /** Sperrregel „höchstens X Datensätze pro Abfrage“, für Listen innerhalb eines Dokuments (z.B. Verzeichnisse). */
  maxRecords?: number;
  /** Zeitzone der Instanz (Einstellung der Arbeitszeiten), für Termine. */
  timezone?: string;
  /** Kontozuordnung der Quelle. */
  accounts: AccountAccess;
  /**
   * Alle Objekte dieser Quelle mit der Angabe, ob die Person sie lesen darf. Ein Eintrag gehört zum tiefsten Objekt,
   * an oder unter dem er liegt. Ist es nicht lesbar (🔴, ⬜, nicht vergeben), lässt der Connector ihn weg, z.B. einen
   * 🔴-Unterordner beim Auflisten seines Elternordners. `allowed`: Darf die laufende Aktion auf diesem Objekt laufen?
   */
  knownObjects?: { name: string; readable: boolean; allowed?: boolean }[];
  /** Meldet eine Änderung der Struktur (siehe StructureChange). */
  structureChanged?: (change: StructureChange) => Promise<void>;
  /** Kurzlebige Adresse zum Herunter- oder Hochladen ausstellen (nur im Werkzeug-Aufruf, siehe FileTransfer). */
  issueTransfer?: (transfer: TransferRequest) => Promise<{ url: string; expiresAt: Date }>;
}

/**
 * Datei über eine kurzlebige Adresse (KONZEPT.md, Abschnitt 8, „Dateien über kurzlebige Adressen“). data-town wandelt
 * nichts um, es reicht die Bytes durch. Die Adresse stellt das Werkzeug aus, eingelöst wird sie über eine eigene Route,
 * die die Rechte für Aktion und Pfad erneut prüft.
 * - download: `path` ist die Datei,
 * - upload mit `version`: ersetzt die Datei `path`, nur wenn sie noch diese Version hat,
 * - upload mit `fileName`: legt im Ordner `path` eine neue Datei an, nie überschreibend.
 */
/** Höchstgröße einer Datei beim Herunter- und Hochladen. */
export const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;

export interface TransferRequest {
  kind: "download" | "upload";
  path: string;
  fileName?: string;
  version?: string;
}

export interface FileTransfer {
  /** Herunterladen: Inhalt, Typ und Name der Datei. */
  download(ctx: ConnectorContext, transfer: TransferRequest, maxBytes: number): Promise<{ bytes: Uint8Array; contentType: string; name: string; logRef?: string }>;
  /** Hochladen: gespeicherter Pfad und Text für die Antwort. `logRef` wie bei ConnectorDocument. */
  upload(ctx: ConnectorContext, transfer: TransferRequest, bytes: Uint8Array, contentType: string): Promise<{ path: string; message: string; logRef?: string }>;
}

/** Aktionen, die laut Gesundheitsprüfung in der ganzen Quelle nicht möglich sind, mit Grund. */
export function unavailableActions(checks: readonly HealthCheck[] | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const check of checks ?? []) for (const id of check.disables ?? []) result[id] ??= check.reason ?? check.message;
  return result;
}

/** Pfad ohne leere und "."-Teile, so wie danach zugegriffen wird. null bei "..", das nie erlaubt ist. */
export function normalizePath(path: string): string | null {
  const parts = path.split("/").filter((part) => part && part !== ".");
  return parts.includes("..") ? null : parts.join("/");
}

/** Vergleichsform eines Namens: Groß- und Kleinschreibung und Unicode-Schreibweise egal. */
export function foldName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * Liegt der Pfad an oder unter einem Objekt, das die Person nicht lesen darf? Es gilt das tiefste passende Objekt in
 * genau dieser Schreibweise. Passt es nur in anderer Schreibweise (Geheim, geheim), ist unklar, welches gemeint ist:
 * dann verborgen.
 */
export function isHidden(ctx: Pick<ConnectorContext, "knownObjects">, name: string): boolean {
  const parts = name.split("/").filter(Boolean);
  const folded = parts.map(foldName);
  let depth = 0;
  let exact: boolean | null = null;
  for (const known of ctx.knownObjects ?? []) {
    const prefix = known.name.split("/").filter(Boolean);
    if (prefix.length === 0 || prefix.length < depth || prefix.some((part, index) => foldName(part) !== folded[index])) continue;
    if (prefix.length > depth) exact = null;
    depth = prefix.length;
    // Genau derselbe Name zweimal: Eines davon ist verschwunden (nie lesbar), etwa ein neu angelegter Ordner. Es gilt das andere.
    if (prefix.every((part, index) => part === parts[index])) exact = exact === true || known.readable;
  }
  return depth > 0 && exact !== true;
}

/** Liegt unter dem Ordner ein bekanntes Objekt, auf dem die laufende Aktion nicht erlaubt ist (🔴, ⬜, weniger Rechte)? */
export function restrictedBelow(ctx: Pick<ConnectorContext, "knownObjects">, path: string): boolean {
  return (ctx.knownObjects ?? []).some((known) => known.name.startsWith(`${path}/`) && known.allowed === false);
}

/**
 * Inhalt im einheitlichen Dokument-Format. Der Connector liefert Text und eigene Metadaten,
 * die Pipeline ergänzt Quelle, Objekt und Einstufung.
 */
export interface ConnectorDocument {
  /** Kennung innerhalb des Objekts, z.B. "issue#12" oder "file:src/main.ts@main". */
  id: string;
  title: string;
  text: string;
  /**
   * Kennung fürs Log, z.B. "fileid:4711" oder "issue#12": Damit lässt sich in der Quelle nachsehen, worum es ging. Nie
   * Pfade, Dateinamen oder andere Texte aus der Quelle. Listen und Suchen melden keine.
   */
  logRef?: string;
  url?: string;
  updatedAt?: string;
  /** Zahl der Datensätze darin, wenn es mehrere sind (Zeilen einer Tabelle). Fürs Log und die Alarme, sonst 1. */
  records?: number;
  /** Gehört das Dokument zu einem anderen Objekt als dem angefragten (z.B. bei Listen), dessen externe Kennung. */
  objectExternalId?: string;
  extra?: Record<string, string | number | boolean | null>;
}

export interface Document {
  text: string;
  metadata: {
    source: string;
    sourceKind: SourceKind;
    object: string;
    classification: Classification;
    id: string;
    title: string;
    url?: string;
    updatedAt?: string;
  } & Record<string, unknown>;
}

/** Eintrag im Aktionskatalog. Rechte werden pro Aktion vergeben. */
export interface ActionDefinition {
  id: string;
  label: string;
  level: ActionLevel;
  /** Nicht Teil der Vorlage „Nur lesen“, z.B. „Anhang lesen“ bei Mail. */
  excludedFromReadOnly?: boolean;
  /**
   * Nur für diese Objektarten, z.B. Kalender in der Nextcloud. Ohne Angabe für alle. Ein Werkzeug findet, prüft und
   * ändert nur Objekte dieser Arten: Ein Ordner und ein Kalender dürfen gleich heißen.
   */
  objectKinds?: readonly string[];
}

/** Passt die Aktion zu dieser Objektart? */
export function actionFits(action: Pick<ActionDefinition, "objectKinds">, kind: string): boolean {
  return !action.objectKinds || action.objectKinds.includes(kind);
}

/** Fügt an einen Text, den die KI schreibt, die Kennzeichnung an, wer es veranlasst hat (KONZEPT.md, Abschnitt 8). */
export function attributionFooter(ctx: ConnectorContext): string {
  const actor = ctx.actor;
  return actor ? `Über Data Town erstellt für ${actor.label} · MCP ${actor.mcp}` : "Über Data Town erstellt";
}

/** Werkzeug, das dem KI-Client angeboten wird. Jedes gehört zu genau einer Aktion. */
export interface ToolDefinition {
  name: string;
  actionId: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  /**
   * Name des Eingabefelds, das das Objekt benennt (z.B. "repo"). Die Pipeline prüft vorher, ob das Objekt
   * freigegeben ist. Ohne objectParam bekommt das Werkzeug alle freigegebenen Objekte der Quelle.
   */
  objectParam?: string;
  /**
   * Wie der Wert aus objectParam auf ein Objekt passt: "exact" (Standard) oder "path": ein Pfad wie
   * "Vertrieb/Angebote/2026/datei.pdf" gehört zum tiefsten bekannten Objekt darüber ("Vertrieb/Angebote").
   */
  objectMatch?: "exact" | "path";
  /** Weitere Objekte aus Eingabefeldern, die ebenfalls freigegeben sein müssen (z.B. Zielordner beim Verschieben). */
  alsoRequires?: { param: string; level: ActionLevel }[];
  run(ctx: ConnectorContext, input: Record<string, unknown>, target: ToolTarget): Promise<ConnectorDocument[]>;
}

/**
 * Objekt(e), auf denen ein Werkzeug läuft. `extra` enthält die geprüften Objekte aus `alsoRequires`, nach dem
 * Namen des Eingabefelds (z.B. der Zielordner beim Verschieben).
 */
export type ToolTarget = { object: SourceObject; extra?: Record<string, SourceObject> } | { objects: SourceObject[] };

export interface Connector {
  kind: SourceKind;
  label: string;
  actions: readonly ActionDefinition[];
  tools: readonly ToolDefinition[];
  healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]>;
  /**
   * Die Struktur der Quelle. `keepUnder`: externe Kennungen, deren Objekte (samt allem
   * darunter) diesmal nicht geprüft werden konnten und deshalb nicht als verschwunden gelten (z.B. ein Postfach,
   * dessen App-Passwort fehlt).
   */
  listObjects?(ctx: ConnectorContext): Promise<DiscoveredObject[] | { objects: DiscoveredObject[]; keepUnder: string[] }>;
  /**
   * Objektarten, deren Namen der Anbieter nicht nennt. Ein Admin benennt sie in data-town; die Namen stehen in der
   * Konfiguration der Quelle (`objectNames`, nach externer Kennung), `listObjects` übernimmt sie.
   */
  namedHere?: readonly string[];
  /**
   * Steht das Objekt im Eingabefeld `param` für ein anderes (Postfach → Posteingang), dessen Name, sonst null. Die
   * Pipeline prüft dann die Rechte des anderen und übergibt es dem Werkzeug.
   */
  standsFor?(param: string, object: Pick<SourceObject, "name" | "kind">): string | null;
  /** Warum ein freigegebenes Objekt kein Schreibziel ist (z.B. „archiviert“), sonst null. */
  writeTargetProblem?(object: Pick<SourceObject, "metadata" | "kind">): string | null;
  /**
   * Hinweis, wenn das Objekt in der Quelle ohne Anmeldung für alle im Internet erreichbar ist, sonst null. Nur nach dem
   * Stand der letzten Synchronisierung. „Offen für die ganze Firma“ zählt nicht. Ohne diese Funktion zeigt die Oberfläche nichts.
   */
  publicNote?(object: Pick<SourceObject, "metadata" | "kind">): string | null;
  /** Herunter- und Hochladen über kurzlebige Adressen. */
  transfer?: FileTransfer;
  /** Zugang per OAuth (Anmelden und „Neu verbinden“ statt eines Formulars mit Passwort). */
  oauth?: OAuthProvider;
  /** Höchste Einstellung, die die Quelle zulässt (z.B. Mail bis ⚡, eine reine Lese-API nur bis „Nur lesen“). */
  maxAccessLevel?: ActionLevel;
  /**
   * Kontozuordnung automatisch über die E-Mail-Adresse (KONZEPT.md, Abschnitt 5): Für welche dieser Personen gibt es
   * ein Konto mit ihrer E-Mail-Adresse als Login? Geprüft mit einer echten Anmeldung.
   */
  findAccounts?(ctx: ConnectorContext, candidates: { userId: string; email: string }[]): Promise<{ userId: string; login: string }[]>;
  /** Prüft ein Konto mit Login und optionalem Geheimnis (Zugangsart C), wirft AccessError bei falschem Zugang. */
  verifyAccount?(ctx: ConnectorContext, login: string, secret: string | null): Promise<void>;
}

/** Fehler beim Zugang (ungültige Zugangsdaten, fehlende Rechte). Das Zugangs-Modul meldet ihn an die Gesundheitsprüfung. */
export class AccessError extends Error {}

/** Fehler, den die KI sehen darf (z.B. „Datei nicht gefunden“). */
export class UserFacingError extends Error {}

export function worstStatus(checks: readonly { status: HealthStatus }[]): HealthStatus {
  if (checks.some((check) => check.status === "red")) return "red";
  if (checks.some((check) => check.status === "yellow")) return "yellow";
  return "green";
}
