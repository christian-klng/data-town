import type { ZodRawShape } from "zod";
import type { Logger } from "../logger.js";

/**
 * Connector-Schnittstelle. Jede Datenquelle (GitHub, später Mail, Nextcloud …) ist ein fest eingebautes Modul
 * unter src/connectors/<name>, das diese Schnittstelle erfüllt. Siehe KONZEPT.md, Abschnitt 5.
 *
 * Ein Connector liefert:
 * 1. den Zugang (Einrichtung läuft über eigene Routen, die Zugangsdaten verwahrt das Zugangs-Modul),
 * 2. eine Gesundheitsprüfung,
 * 3. einen Aktionskatalog mit Stufen 👁 ✏️ ⚡ und den Werkzeugen, die der KI angeboten werden,
 * 4. bei tiefen Connectors die Struktur (Objekte) für Synchronisierung und Einstufung,
 * 5. Inhalte im einheitlichen Dokument-Format,
 * 6. optional „Änderungen seit …“.
 *
 * Rechte, Einstufung, Filtern und Log sind NICHT Sache des Connectors, das erledigt die Pipeline in src/mcp.
 */

export type SourceKind = "github";

/** Einstufung eines Objekts (KONZEPT.md, Abschnitt 7). */
export type Classification = "unclassified" | "public" | "internal" | "personal" | "blocked";
export const CLASSIFICATIONS: readonly Classification[] = ["unclassified", "public", "internal", "personal", "blocked"];
/** Nur diese Stufen dürfen MCPs sehen. ⬜ und 🔴 sind für die KI unsichtbar. */
export const RELEASABLE: readonly Classification[] = ["public", "internal", "personal"];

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
}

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
}

/** Ein Objekt, wie die Synchronisierung es in der Quelle vorfindet. */
export interface DiscoveredObject {
  externalId: string;
  kind: string;
  name: string;
  metadata: Record<string, unknown>;
}

/** Zugriff auf die Zugangsdaten der Quelle (Zugangs-Modul, src/access). */
export interface CredentialAccess {
  get<T>(): Promise<T>;
  /** Kurzlebige Tokens zwischenspeichern und bei Bedarf erneuern. */
  cached(key: string, fetcher: () => Promise<{ value: string; expiresAt: Date }>): Promise<string>;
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
  url?: string;
  updatedAt?: string;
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
  run(ctx: ConnectorContext, input: Record<string, unknown>, target: ToolTarget): Promise<ConnectorDocument[]>;
}

export type ToolTarget = { object: SourceObject } | { objects: SourceObject[] };

/** Änderung für „Änderungen seit …“ (Grundlage für den späteren Index). */
export interface Change {
  id: string;
  kind: "created" | "updated" | "deleted";
  at: string;
}

export interface Connector {
  kind: SourceKind;
  label: string;
  depth: "deep" | "flat";
  actions: readonly ActionDefinition[];
  tools: readonly ToolDefinition[];
  healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]>;
  /** Nur bei tiefen Connectors: die Struktur der Quelle. */
  listObjects?(ctx: ConnectorContext): Promise<DiscoveredObject[]>;
  /** Optional: Was hat sich in einem Objekt seit einem Zeitpunkt geändert? */
  changesSince?(ctx: ConnectorContext, object: SourceObject, since: Date): Promise<Change[]>;
  /** Warum ein freigegebenes Objekt kein Schreibziel ist (z.B. „archiviert“), sonst null. */
  writeTargetProblem?(object: Pick<SourceObject, "metadata">): string | null;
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
