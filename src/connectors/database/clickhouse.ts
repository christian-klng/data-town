import http from "node:http";
import https from "node:https";
import { buildSelect, CONNECT_TIMEOUT_MS, databaseError, MAX_CELL, QUERY_TIMEOUT_MS, rootCode, tableResult, type Column, type ErrorKind, type OpenDatabase } from "./types.js";

/** ClickHouse über die HTTP-Schnittstelle, ohne Treiber. Jede Abfrage läuft mit readonly=1 und Zeitlimit. */

const quote = (name: string) => `\`${name.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
const MAX_RESPONSE = 64 * 1024 * 1024;

function errorKind(code: string): ErrorKind | null {
  if (["192", "193", "194", "516"].includes(code)) return "auth";
  if (code === "81") return "database";
  if (code === "497") return "denied";
  if (code === "159" || code === "160") return "timeout";
  if (["16", "47", "60"].includes(code)) return "missing";
  // Werte, die sich nicht umwandeln oder vergleichen lassen.
  if (["6", "26", "27", "38", "41", "43", "53", "69", "70", "72", "349", "376", "386", "457", "691"].includes(code)) return "value";
  return null;
}

/** Werte für Parameter erwartet ClickHouse mit Fluchtzeichen wie in TSV. */
const escapeParam = (value: string) => value.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\0/g, "\\0");

export const openClickhouse: OpenDatabase = async (config, credentials) => {
  const send = (text: string, search: URLSearchParams) =>
    new Promise<{ status: number; body: string; code: string | null }>((resolve, reject) => {
      const request = (config.tls ? https : http).request(
        {
          host: config.host.replace(/^\[|\]$/g, ""),
          port: config.port ?? (config.tls ? 8443 : 8123),
          method: "POST",
          path: `/?${search.toString()}`,
          headers: {
            authorization: `Basic ${Buffer.from(`${config.user}:${credentials.password}`).toString("base64")}`,
            "content-type": "text/plain; charset=utf-8",
          },
          ...(config.tls ? { rejectUnauthorized: !config.allowSelfSigned } : {}),
          agent: false,
          timeout: CONNECT_TIMEOUT_MS + QUERY_TIMEOUT_MS,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE) request.destroy(Object.assign(new Error("Antwort zu groß"), { code: "RESPONSE_TOO_LARGE" }));
            else chunks.push(chunk);
          });
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), code: (response.headers["x-clickhouse-exception-code"] as string | undefined) ?? null }),
          );
          response.on("error", reject);
        },
      );
      // Wer nach dieser Zeit nicht verbunden ist, wird es auch nicht mehr.
      const connecting = setTimeout(() => request.destroy(Object.assign(new Error("Zeitüberschreitung"), { code: "ETIMEDOUT" })), CONNECT_TIMEOUT_MS);
      request.on("socket", (socket) => socket.once(config.tls ? "secureConnect" : "connect", () => clearTimeout(connecting)));
      request.on("close", () => clearTimeout(connecting));
      request.on("timeout", () => request.destroy(Object.assign(new Error("Zeitüberschreitung"), { code: "ETIMEDOUT" })));
      request.on("error", reject);
      request.end(text);
    });

  /** Ist der Nutzer selbst schon auf readonly=1 festgelegt, lehnt ClickHouse jede Einstellung ab. */
  let settings = true;
  const query = async (text: string, params: Record<string, string> = {}): Promise<unknown[][]> => {
    const search = new URLSearchParams({ database: config.database, default_format: "JSONCompact" });
    if (settings) {
      search.set("readonly", "1");
      search.set("max_execution_time", String(QUERY_TIMEOUT_MS / 1000));
    }
    for (const [name, value] of Object.entries(params)) search.set(`param_${name}`, escapeParam(value));
    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(text, search);
    } catch (error) {
      throw databaseError(null, rootCode(error));
    }
    const code = result.code ?? /^Code: (\d+)/.exec(result.body)?.[1] ?? null;
    if (code === "164" && settings) {
      settings = false;
      return query(text, params);
    }
    if (code) throw databaseError(errorKind(code), `ClickHouse ${code}`);
    if (result.status !== 200) throw databaseError(null, `HTTP ${result.status}`);
    try {
      return (JSON.parse(result.body) as { data: unknown[][] }).data;
    } catch {
      // Bricht eine Abfrage mittendrin ab, steht der Fehler am Ende einer Antwort mit Status 200.
      const late = /Code: (\d+)/.exec(result.body.slice(-4_000))?.[1];
      throw late ? databaseError(errorKind(late), `ClickHouse ${late}`) : databaseError(null, "keine ClickHouse-Antwort");
    }
  };

  const columns = async (table: { schema: string; name: string }): Promise<Column[]> =>
    (await query("SELECT name, type FROM system.columns WHERE database = {d:String} AND table = {t:String} ORDER BY position", { d: table.schema, t: table.name })).map((row) => ({
      name: String(row[0]),
      type: String(row[1]),
    }));

  const version = String((await query("SELECT version()"))[0]![0]);

  return {
    version: async () => `ClickHouse ${version}`,
    canWrite: async () => {
      const readonly = await query("SELECT value FROM system.settings WHERE name = 'readonly' AND changed").catch(() => []);
      // Ohne eigene Einstellungen (settings = false) kommt readonly=1 vom Nutzer selbst.
      if (!settings && String(readonly[0]?.[0]) === "1") return false;
      const grants = await query("SHOW GRANTS");
      return grants.some((row) => /\b(ALL|INSERT|ALTER|CREATE|DROP|TRUNCATE|DELETE|UPDATE|SYSTEM|OPTIMIZE|KILL|ACCESS MANAGEMENT)\b/i.test((/^GRANT (.+?) ON /i.exec(String(row[0]))?.[1] ?? "").replace(/\([^)]*\)/g, "")));
    },
    tables: async (max) =>
      (
        await query(`SELECT name, engine FROM system.tables WHERE database = {d:String} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY name LIMIT ${Math.trunc(max)}`, {
          d: config.database,
        })
      ).map((row) => ({ schema: config.database, name: String(row[0]), view: String(row[1]).endsWith("View") })),
    columns,
    rows: async (table, request) => {
      const params: Record<string, string> = {};
      const param = (value: string) => {
        const name = `p${Object.keys(params).length}`;
        params[name] = value;
        return `{${name}:String}`;
      };
      const { text, shown } = buildSelect(
        {
          quote,
          cell: ({ name }) => `substringUTF8(toString(${quote(name)}), 1, ${MAX_CELL + 1})`,
          compare: ({ name, type }, operator, value) => {
            const inner = type.replace(/^LowCardinality\((.*)\)$/, "$1").replace(/^Nullable\((.*)\)$/, "$1");
            const time = /^DateTime(?:64)?\b(?:\(.*'([A-Za-z0-9_+\-/]+)'\))?/.exec(inner);
            const parsed = time
              ? `parseDateTime64BestEffort(${param(value)}, 6${time[1] ? `, '${time[1]}'` : ""})`
              : /^(String|FixedString)/.test(inner)
                ? param(value)
                : `CAST(${param(value)} AS ${inner})`;
            return `${quote(name)} ${operator} ${parsed}`;
          },
          contains: ({ name }, value) => `positionCaseInsensitiveUTF8(toString(${quote(name)}), ${param(value)}) > 0`,
        },
        table,
        await columns(table),
        request,
      );
      return tableResult(shown, await query(text, params), request.limit);
    },
    close: async () => undefined,
  };
};
