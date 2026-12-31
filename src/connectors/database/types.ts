import { BLOCKED_CODE, BLOCKED_MESSAGE } from "../../safety/outbound.js";
import { AccessError, UserFacingError } from "../types.js";

/** Gemeinsame Typen der Datenbank-Quelle (KONZEPT.md, Abschnitt 8, „Datenbank“). */

export const DATABASE_ENGINES = ["clickhouse", "mariadb", "mongodb", "mysql", "postgresql", "supabase"] as const;
export type DatabaseEngine = (typeof DATABASE_ENGINES)[number];

export const ENGINE_LABELS: Record<DatabaseEngine, string> = {
  clickhouse: "ClickHouse",
  mariadb: "MariaDB",
  mongodb: "MongoDB",
  mysql: "MySQL",
  postgresql: "PostgreSQL",
  supabase: "Supabase",
};

export interface DatabaseConfig {
  engine: DatabaseEngine;
  host: string;
  /** null nur bei MongoDB mit SRV-Adresse. */
  port: number | null;
  database: string;
  /** Leer nur bei MongoDB ohne Anmeldung. */
  user: string;
  tls: boolean;
  /** Verschlüsselt, aber ohne Prüfung des Zertifikats. */
  allowSelfSigned: boolean;
  /** Erstes Stück aller Objektnamen, eindeutig unter den Datenbank-Quellen: Tabellen heißen in vielen Datenbanken gleich. */
  root: string;
  /** Nur MongoDB: Adresse über DNS-SRV (z.B. Atlas). */
  srv?: boolean;
  /** Nur MongoDB: Datenbank, in der das Konto angelegt ist. */
  authDatabase?: string;
}

export interface DatabaseCredentials {
  password: string;
}

export interface TableRef {
  schema: string;
  name: string;
}

export interface TableInfo extends TableRef {
  view: boolean;
}

export interface Column {
  name: string;
  type: string;
}

export const FILTER_OPERATORS = ["=", "!=", "<", "<=", ">", ">=", "contains", "is_null", "not_null"] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface Filter {
  column: string;
  operator: FilterOperator;
  value?: string | number | boolean;
}

export interface RowQuery {
  columns?: string[];
  filter: Filter[];
  sort: { column: string; direction: "asc" | "desc" }[];
  limit: number;
  offset: number;
}

export interface RowResult {
  /** Kopfzeile der Tabelle, bei Dokumenten (MongoDB) leer. */
  header: string[];
  lines: string[];
  /** Es gibt weitere Zeilen. */
  more: boolean;
}

/** Eine offene Verbindung. Sie lebt nur für einen Aufruf, gelesen wird immer mit Zeitlimit. */
export interface DatabaseSession {
  /** Name und Version, z.B. „PostgreSQL 17.2“. */
  version(): Promise<string>;
  /** Darf der Nutzer mehr als lesen? */
  canWrite(): Promise<boolean>;
  /** Tabellen und Ansichten, die der Nutzer lesen darf, höchstens `max`. */
  tables(max: number): Promise<TableInfo[]>;
  columns(table: TableRef): Promise<Column[]>;
  rows(table: TableRef, query: RowQuery): Promise<RowResult>;
  /** Tabellen, die wegen ihres Zeilenschutzes (RLS) für diesen Nutzer immer leer sind (nur PostgreSQL). */
  hiddenTables?(): Promise<string[]>;
  /** Woran sich dieselbe Datenbank auch unter anderer Adresse erkennen lässt (nur PostgreSQL, wie data-town selbst). */
  identity?(): Promise<string>;
  close(): Promise<void>;
}

export type OpenDatabase = (config: DatabaseConfig, credentials: DatabaseCredentials) => Promise<DatabaseSession>;

export const CONNECT_TIMEOUT_MS = 10_000;
/** Zeitlimit einer Abfrage in der Datenbank selbst. */
export const QUERY_TIMEOUT_MS = 20_000;
/** Längere Werte werden schon in der Datenbank gekürzt. */
export const MAX_CELL = 2_000;
/** Höchstlänge einer Antwort. */
export const MAX_TEXT = 200_000;

// ---- Fehler ---------------------------------------------------------------------------------------------------------
// Meldungen der Datenbank enthalten oft Werte und Namen. Weitergegeben wird deshalb nur eine eigene Meldung mit dem Code.

export type ErrorKind = "auth" | "database" | "denied" | "timeout" | "value" | "missing";

export function databaseError(kind: ErrorKind | null, code: unknown): Error {
  const detail = typeof code === "string" || typeof code === "number" ? String(code).slice(0, 60) : "unbekannter Fehler";
  switch (kind) {
    case "auth":
      return new AccessError("Die Datenbank lehnt die Anmeldung ab. Bitte Benutzer und Passwort prüfen.");
    case "database":
      return new AccessError("Die Datenbank mit diesem Namen gibt es nicht, oder der Nutzer darf sie nicht öffnen.");
    case "denied":
      return new UserFacingError("Der Datenbanknutzer darf diese Daten nicht lesen.");
    case "timeout":
      return new UserFacingError("Die Abfrage dauert zu lange und wurde abgebrochen. Bitte enger filtern oder weniger Spalten lesen.");
    case "value":
      return new UserFacingError("Ein Filterwert passt nicht zum Typ der Spalte. Die Typen zeigt database_describe_table.");
    case "missing":
      return new UserFacingError("Die Tabelle oder eine Spalte gibt es in der Datenbank nicht mehr.");
    default:
      return new Error(connectionMessage(detail));
  }
}

function connectionMessage(code: string): string {
  if (code === BLOCKED_CODE) return BLOCKED_MESSAGE;
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ALTNAME/.test(code)) return `Das Zertifikat der Datenbank ist nicht vertrauenswürdig (${code}).`;
  if (/SSL|TLS|EPROTO/.test(code)) return "Die Datenbank bietet unter dieser Adresse keine Verschlüsselung an.";
  if (code === "ECONNRESET") return "Die Verbindung wurde abgebrochen. Vermutlich passt die Einstellung zur Verschlüsselung nicht zum Server (ECONNRESET).";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `Der Server ist unter diesem Namen nicht zu finden (${code}).`;
  if (code === "ECONNREFUSED") return "Der Server lehnt die Verbindung ab. Bitte Adresse und Port prüfen (ECONNREFUSED).";
  if (/TIMEOUT|TIMEDOUT/.test(code)) return `Der Server antwortet nicht, vermutlich eine Firewall (${code}).`;
  return `Die Datenbank ist nicht erreichbar oder meldet einen Fehler (${code}).`;
}

/** Der Code des eigentlichen Fehlers, auch wenn ein Treiber ihn verpackt. */
export function rootCode(error: unknown): string | undefined {
  let current = error as { code?: unknown; cause?: unknown; errors?: unknown[]; reason?: unknown } | undefined;
  let found: string | undefined;
  for (let depth = 0; current && typeof current === "object" && depth < 6; depth += 1) {
    if (typeof current.code === "string") found = current.code;
    current = (current.cause ?? current.errors?.[0]) as typeof current;
  }
  return found;
}

// ---- Ausgabe --------------------------------------------------------------------------------------------------------

/** Eine Zelle in einer Markdown-Tabelle. Werte kommen auf MAX_CELL + 1 Zeichen gekürzt aus der Datenbank. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  const text = String(value);
  const short = text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…` : text;
  return short.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n|\r/g, "\\n");
}

/** Die gewünschten Spalten, geprüft gegen die Tabelle: Nur Namen aus der Datenbank kommen in eine Abfrage. */
export function pickColumns(all: Column[], query: RowQuery): { shown: Column[]; find: (name: string) => Column } {
  const byName = new Map(all.map((column) => [column.name, column]));
  const find = (name: string) => {
    const column = byName.get(name);
    if (!column) throw new UserFacingError(`Die Spalte „${name}“ gibt es nicht. Die Spalten zeigt database_describe_table.`);
    return column;
  };
  const shown = query.columns?.length ? [...new Set(query.columns)].map(find) : all;
  if (!shown.length) throw new UserFacingError("Diese Tabelle hat keine lesbaren Spalten.");
  return { shown, find };
}

export function filterValue(filter: Filter): string {
  if (filter.value === undefined) throw new UserFacingError(`Für „${filter.column} ${filter.operator}“ fehlt der Wert.`);
  return String(filter.value);
}

const NUMBER = /^[+-]?\d{1,40}(\.\d{1,30})?$/;
/** MySQL macht aus Text still die Zahl 0, deshalb wird vorher geprüft. */
export function requireNumber(value: string): string {
  if (!NUMBER.test(value.trim())) throw databaseError("value", null);
  return value.trim();
}

/** Suchtext für LIKE mit „|“ als Fluchtzeichen. */
export const likePattern = (value: string) => `%${value.replace(/[|%_]/g, "|$&")}%`;

/** Baut SELECT für die SQL-Datenbanken. Namen sind geprüft und maskiert, Werte gehen immer als Parameter mit. */
export function buildSelect(
  dialect: {
    quote(name: string): string;
    cell(column: Column): string;
    /** Bedingung für einen Vergleich, `param` hängt den Wert an und liefert den Platzhalter. */
    compare(column: Column, operator: "=" | "!=" | "<" | "<=" | ">" | ">=", value: string): string;
    contains(column: Column, value: string): string;
  },
  table: TableRef,
  all: Column[],
  query: RowQuery,
): { text: string; shown: Column[] } {
  const { shown, find } = pickColumns(all, query);
  const where = query.filter.map((filter) => {
    const column = find(filter.column);
    if (filter.operator === "is_null") return `${dialect.quote(column.name)} IS NULL`;
    if (filter.operator === "not_null") return `${dialect.quote(column.name)} IS NOT NULL`;
    const value = filterValue(filter);
    return filter.operator === "contains" ? dialect.contains(column, value) : dialect.compare(column, filter.operator, value);
  });
  const order = query.sort.map((entry) => `${dialect.quote(find(entry.column).name)} ${entry.direction === "desc" ? "DESC" : "ASC"}`);
  // Eine Zeile mehr zeigt, ob es weitergeht.
  const text = [
    `SELECT ${shown.map((column, index) => `${dialect.cell(column)} AS c${index}`).join(", ")}`,
    `FROM ${dialect.quote(table.schema)}.${dialect.quote(table.name)}`,
    where.length ? `WHERE ${where.join(" AND ")}` : "",
    order.length ? `ORDER BY ${order.join(", ")}` : "",
    `LIMIT ${Math.trunc(query.limit) + 1} OFFSET ${Math.trunc(query.offset)}`,
  ]
    .filter(Boolean)
    .join(" ");
  return { text, shown };
}

export function tableResult(shown: Column[], rows: unknown[][], limit: number): RowResult {
  return {
    header: shown.map((column) => cellText(column.name)),
    lines: rows.slice(0, limit).map((row) => `| ${row.map(cellText).join(" | ")} |`),
    more: rows.length > limit,
  };
}
