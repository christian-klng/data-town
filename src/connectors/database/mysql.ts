import mysql, { type RowDataPacket } from "mysql2/promise";
import { buildSelect, CONNECT_TIMEOUT_MS, databaseError, likePattern, MAX_CELL, QUERY_TIMEOUT_MS, requireNumber, rootCode, tableResult, type Column, type ErrorKind, type OpenDatabase } from "./types.js";

/** MySQL und MariaDB: gleicher Treiber, das Zeitlimit heißt verschieden. Gelesen wird in Nur-Lesen-Transaktionen. */

const quote = (name: string) => `\`${name.replace(/`/g, "``")}\``;
const INTEGER = /^(tinyint|smallint|mediumint|int|bigint|year)\b/i;
const DECIMAL = /^decimal\b/i;
const FLOAT = /^(float|double)\b/i;
const BIT = /^bit\b/i;
const BINARY = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|geometry|point|linestring|polygon|multipoint|multilinestring|multipolygon|geomcollection|geometrycollection|vector)\b/i;
const TIME = /^(date|datetime|timestamp|time)\b/i;

function errorKind(code: string | undefined): ErrorKind | null {
  switch (code) {
    case "ER_ACCESS_DENIED_ERROR":
    case "ER_NOT_SUPPORTED_AUTH_MODE":
      return "auth";
    case "ER_BAD_DB_ERROR":
    case "ER_DBACCESS_DENIED_ERROR":
      return "database";
    case "ER_TABLEACCESS_DENIED_ERROR":
    case "ER_COLUMNACCESS_DENIED_ERROR":
    case "ER_VIEW_INVALID":
      return "denied";
    case "ER_QUERY_TIMEOUT":
    case "ER_STATEMENT_TIMEOUT":
    case "PROTOCOL_SEQUENCE_TIMEOUT":
      return "timeout";
    case "ER_NO_SUCH_TABLE":
    case "ER_BAD_FIELD_ERROR":
      return "missing";
    case "ER_WRONG_VALUE":
    case "ER_TRUNCATED_WRONG_VALUE":
    case "ER_DATA_OUT_OF_RANGE":
      return "value";
    default:
      return null;
  }
}

const WRITE_PRIVILEGE = /\b(ALL PRIVILEGES|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE|SUPER|FILE|EVENT|TRIGGER|GRANT OPTION)\b/i;

/** Zeilen aus SHOW GRANTS: Zählt nur, was vor ON steht, nicht die Namen der Tabellen und Spalten. */
export function grantsWrite(grants: string[]): boolean {
  return grants.some((grant) => {
    const match = /^GRANT (.+?) ON /i.exec(grant.replace(/\([^)]*\)/g, ""));
    return match ? WRITE_PRIVILEGE.test(match[1]!) || /WITH GRANT OPTION/i.test(grant) : false;
  });
}

export const openMysql: OpenDatabase = async (config, credentials) => {
  const fail = (error: unknown) => {
    // MariaDB meldet das Zeitlimit mit einer Nummer, die der Treiber nicht benennt.
    const code = (error as { errno?: number }).errno === 1969 ? "ER_STATEMENT_TIMEOUT" : rootCode(error);
    // Der Treiber überschreibt den Code von OpenSSL, nur die Meldung nennt noch den Grund.
    const certificate = code === "HANDSHAKE_SSL_ERROR" && /certificate|altname/i.test((error as Error).message);
    return databaseError(errorKind(code), certificate ? "CERT_UNTRUSTED" : code);
  };
  let connection: mysql.Connection;
  try {
    connection = await mysql.createConnection({
      host: config.host,
      port: config.port ?? 3306,
      database: config.database,
      user: config.user,
      password: credentials.password,
      ...(config.tls ? { ssl: { rejectUnauthorized: !config.allowSelfSigned, verifyIdentity: !config.allowSelfSigned, minVersion: "TLSv1.2" } } : {}),
      // MySQL ab 8 verlangt das ohne TLS für die übliche Anmeldung. Dass die Verbindung ungeschützt ist, sagt das Formular.
      allowPublicKeyRetrieval: !config.tls,
      connectTimeout: CONNECT_TIMEOUT_MS,
      charset: "utf8mb4",
      multipleStatements: false,
    });
  } catch (error) {
    throw fail(error);
  }
  // Ohne Empfänger würde ein Verbindungsabbruch zwischen zwei Abfragen den Prozess beenden.
  connection.on("error", () => undefined);
  const query = async (text: string, params: string[] = []): Promise<RowDataPacket[]> => {
    try {
      const [rows] = await connection.query<RowDataPacket[]>({ sql: text, values: params, timeout: QUERY_TIMEOUT_MS + 5_000 });
      return rows;
    } catch (error) {
      throw fail(error);
    }
  };
  let mariadb = false;
  let version = "";
  try {
    version = String((await query("SELECT VERSION() AS v"))[0]!.v);
    mariadb = /mariadb/i.test(version);
    await query(mariadb ? `SET SESSION max_statement_time = ${QUERY_TIMEOUT_MS / 1000}` : `SET SESSION max_execution_time = ${QUERY_TIMEOUT_MS}`);
    // Der Treiber setzt Werte selbst ein und rechnet dabei mit dem üblichen Fluchtzeichen, egal wie der Server eingestellt ist.
    await query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    await query("SET SESSION TRANSACTION READ ONLY");
  } catch (error) {
    connection.destroy();
    throw error;
  }

  const columns = async (table: { schema: string; name: string }): Promise<Column[]> =>
    (
      await query("SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION", [
        table.schema,
        table.name,
      ])
    ).map((row) => ({ name: String(row.name), type: String(row.type) }));

  return {
    version: async () => `${mariadb ? "MariaDB" : "MySQL"} ${/^[\d.]+/.exec(version)?.[0] ?? version}`,
    canWrite: async () => grantsWrite((await query("SHOW GRANTS")).map((row) => String(Object.values(row)[0]))),
    tables: async (max) =>
      (
        await query(
          `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN ('BASE TABLE', 'VIEW', 'SYSTEM VERSIONED') ORDER BY TABLE_NAME LIMIT ${Math.trunc(max)}`,
          [config.database],
        )
      ).map((row) => ({ schema: String(row.s), name: String(row.name), view: row.type === "VIEW" })),
    columns,
    rows: async (table, request) => {
      const params: string[] = [];
      const param = (value: string) => {
        params.push(value);
        return "?";
      };
      const { text, shown } = buildSelect(
        {
          quote,
          cell: ({ name, type }) =>
            BINARY.test(type)
              ? `CONCAT('(binär, ', OCTET_LENGTH(${quote(name)}), ' Bytes)')`
              : BIT.test(type)
                ? `CAST(${quote(name)} + 0 AS CHAR)`
                : `LEFT(CAST(${quote(name)} AS CHAR), ${MAX_CELL + 1})`,
          compare: ({ name, type }, operator, raw) => {
            const op = operator === "!=" ? "<>" : operator;
            const value = raw === "true" ? "1" : raw === "false" ? "0" : raw;
            if (INTEGER.test(type) || BIT.test(type)) {
              const number = requireNumber(value);
              // Ganze Zahlen als Ganzzahl vergleichen: genau und mit Index.
              const cast = /^\+?\d{1,19}$/.test(number) ? "UNSIGNED" : /^-\d{1,18}$/.test(number) ? "SIGNED" : "DECIMAL(65,20)";
              return `${quote(name)} ${op} CAST(${param(number)} AS ${cast})`;
            }
            if (DECIMAL.test(type)) return `${quote(name)} ${op} CAST(${param(requireNumber(value))} AS DECIMAL(65,20))`;
            if (FLOAT.test(type)) return `${quote(name)} ${op} (${param(requireNumber(value))} + 0e0)`;
            if (TIME.test(type)) {
              if (!/^\d{2,4}[-:]\d{2}/.test(raw)) throw databaseError("value", null);
              return `${quote(name)} ${op} ${param(raw)}`;
            }
            if (BINARY.test(type)) throw databaseError("value", null);
            if (/^(json|enum|set)\b/i.test(type)) return `CAST(${quote(name)} AS CHAR) ${op} ${param(raw)}`;
            return `${quote(name)} ${op} ${param(raw)}`;
          },
          contains: ({ name }, value) => `CAST(${quote(name)} AS CHAR) LIKE ${param(likePattern(value))} ESCAPE '|'`,
        },
        table,
        await columns(table),
        request,
      );
      const rows = await query(text, params);
      return tableResult(shown, rows.map((row) => shown.map((_, index) => row[`c${index}`])), request.limit);
    },
    close: async () => connection.destroy(),
  };
};
