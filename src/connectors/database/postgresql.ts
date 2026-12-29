import { isIP } from "node:net";
import postgres from "postgres";
import { AccessError } from "../types.js";
import { SUPABASE_CA, SUPABASE_SCHEMAS } from "./supabase.js";
import { buildSelect, CONNECT_TIMEOUT_MS, databaseError, likePattern, MAX_CELL, QUERY_TIMEOUT_MS, rootCode, tableResult, type Column, type DatabaseConfig, type DatabaseCredentials, type DatabaseSession, type ErrorKind } from "./types.js";

/** PostgreSQL, auch als Supabase. Jede Abfrage läuft in einer Nur-Lesen-Transaktion mit Zeitlimit, auch hinter einem Pooler. */

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Startzeit des Servers und Name der Datenbank: erkennt die eigene Datenbank von data-town auch unter anderer Adresse. */
export const IDENTITY_QUERY = "select extract(epoch from pg_postmaster_start_time())::text || '|' || current_database() as identity";

function errorKind(code: string | undefined): ErrorKind | null {
  if (!code) return null;
  if (code === "28P01" || code === "28000") return "auth";
  if (code === "3D000") return "database";
  if (code === "42501") return "denied";
  if (code === "57014") return "timeout";
  if (code === "42P01" || code === "42703" || code === "3F000") return "missing";
  // Falsche Werte (22…) und Typen, die sich nicht vergleichen lassen (z.B. json).
  if (code.startsWith("22") || code === "42883" || code === "42846") return "value";
  return null;
}

/** `ca` ist nur für Tests austauschbar. */
export async function openPostgres(config: DatabaseConfig, credentials: DatabaseCredentials, ca: string[] = SUPABASE_CA): Promise<DatabaseSession> {
  const supabase = config.engine === "supabase";
  /** Schemas, die nie erscheinen und bei den Rechten nicht zählen. */
  const own = `n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'${supabase ? ` and n.nspname not in (${SUPABASE_SCHEMAS.map((name) => `'${name}'`).join(", ")})` : ""}`;
  const sql = postgres({
    host: config.host,
    port: config.port ?? 5432,
    database: config.database,
    user: config.user,
    // Als Funktion, damit ein leeres Passwort nicht durch PGPASSWORD ersetzt wird.
    password: () => credentials.password,
    ssl: config.tls ? { rejectUnauthorized: !config.allowSelfSigned, ...(supabase ? { ca } : {}), ...(isIP(config.host) ? {} : { servername: config.host }) } : false,
    max: 1,
    connect_timeout: CONNECT_TIMEOUT_MS / 1000,
    // Pooler (z.B. PgBouncer) kennen keine vorbereiteten Abfragen über Transaktionen hinweg.
    prepare: false,
    fetch_types: false,
    connection: { application_name: "data-town" },
    onnotice: () => {},
  });
  const run = async (text: string, params: string[] = []): Promise<Record<string, unknown>[]> => {
    try {
      return await sql.begin("read only", async (tx) => {
        await tx.unsafe(`set local statement_timeout = ${QUERY_TIMEOUT_MS}`);
        return (await tx.unsafe(text, params)) as unknown as Record<string, unknown>[];
      });
    } catch (error) {
      const code = rootCode(error);
      // Der Pooler von Supabase meldet eine unbekannte Projekt-Kennung oder einen unbekannten Nutzer so.
      if (supabase && (code === "XX000" || errorKind(code) === "auth")) {
        throw new AccessError("Supabase lehnt die Anmeldung ab. Bitte Projekt-Kennung, Adresse des Poolers und Passwort prüfen, und ob es den Benutzer data_town_leser gibt.");
      }
      throw databaseError(errorKind(code), code);
    }
  };
  const columns = async (table: { schema: string; name: string }): Promise<Column[]> =>
    (
      await run(
        `select a.attname::text as name, format_type(a.atttypid, null) as type
         from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1::text and c.relname = $2::text and a.attnum > 0 and not a.attisdropped
           and has_column_privilege(c.oid, a.attnum, 'SELECT')
         order by a.attnum`,
        [table.schema, table.name],
      )
    ).map((row) => ({ name: String(row.name), type: String(row.type) }));

  return {
    version: async () => `PostgreSQL ${String((await run("select split_part(current_setting('server_version'), ' ', 1) as v"))[0]!.v)}`,
    canWrite: async () =>
      (
        await run(
          `select (select rolsuper from pg_roles where rolname = current_user)
             or exists (
               select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where c.relkind in ('r', 'p', 'v', 'f') and ${own}
                 and (has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') or has_any_column_privilege(c.oid, 'INSERT, UPDATE'))
             ) as w`,
        )
      )[0]!.w === true,
    tables: async (max) =>
      (
        await run(
          `select n.nspname::text as schema, c.relname::text as name, c.relkind in ('v', 'm') as view
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
             and ${own}
             and has_schema_privilege(n.oid, 'USAGE') and has_any_column_privilege(c.oid, 'SELECT')
           order by 1, 2 limit ${Math.trunc(max)}`,
        )
      ).map((row) => ({ schema: String(row.schema), name: String(row.name), view: row.view === true })),
    columns,
    rows: async (table, query) => {
      const params: string[] = [];
      const param = (value: string) => `$${params.push(value)}::text`;
      const { text, shown } = buildSelect(
        {
          quote,
          cell: ({ name, type }) =>
            type === "bytea" ? `'(binär, ' || octet_length(${quote(name)}) || ' Bytes)'` : `left(${quote(name)}::text, ${MAX_CELL + 1})`,
          // Der Typname stammt aus format_type und ist dort schon maskiert.
          compare: ({ name, type }, operator, value) => `${quote(name)} ${operator === "!=" ? "<>" : operator} (${param(value)})::${type}`,
          contains: ({ name }, value) => `${quote(name)}::text ilike ${param(likePattern(value))} escape '|'`,
        },
        table,
        await columns(table),
        query,
      );
      const rows = await run(text, params);
      return tableResult(shown, rows.map((row) => shown.map((_, index) => row[`c${index}`])), query.limit);
    },
    hiddenTables: async () =>
      (
        await run(
          `select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind in ('r', 'p') and c.relrowsecurity and ${own}
             and has_schema_privilege(n.oid, 'USAGE') and has_any_column_privilege(c.oid, 'SELECT') and row_security_active(c.oid)
             and not exists (
               select 1 from pg_policy p, unnest(p.polroles) as role
               where p.polrelid = c.oid and p.polpermissive and p.polcmd in ('r', '*')
                 and case when role = 0 then true else pg_has_role(role, 'USAGE') end
             )
           order by 1 limit 1000`,
        )
      ).map((row) => String(row.name)),
    identity: async () => String((await run(IDENTITY_QUERY))[0]!.identity),
    close: () => sql.end({ timeout: 1 }),
  };
}
