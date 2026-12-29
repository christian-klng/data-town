import { createHash } from "node:crypto";
import { z } from "zod";
import { nameSegment } from "../http.js";
import { UserFacingError, type Connector, type ConnectorContext, type DiscoveredObject, type HealthCheck, type SourceObject, type ToolDefinition, type ToolTarget } from "../types.js";
import { openClickhouse } from "./clickhouse.js";
import { openMongo } from "./mongodb.js";
import { openMysql } from "./mysql.js";
import { openPostgres } from "./postgresql.js";
import { FILTER_OPERATORS, MAX_TEXT, type DatabaseConfig, type DatabaseCredentials, type DatabaseEngine, type DatabaseSession, type Filter, type OpenDatabase, type RowQuery, type TableRef } from "./types.js";

/**
 * Datenbank-Connector (KONZEPT.md, Abschnitt 8, „Datenbank“), Zugangsmuster B: ein Datenbanknutzer, der nur lesen darf.
 * Objekte: Schemas (bei PostgreSQL) bzw. die Datenbank, darunter Tabellen und Ansichten. Nur 👁.
 * Es gibt bewusst kein freies SQL: Über Joins, Unterabfragen und Funktionen käme die KI an gesperrte Tabellen. data-town
 * baut jede Abfrage selbst, für genau eine freigegebene Tabelle.
 */

const OPEN: Record<DatabaseEngine, OpenDatabase> = {
  clickhouse: openClickhouse,
  mariadb: openMysql,
  mongodb: openMongo,
  mysql: openMysql,
  postgresql: openPostgres,
  supabase: openPostgres,
};
const MAX_OBJECTS = 2_000;
const MAX_ROWS = 500;

export async function withDatabase<T>(config: DatabaseConfig, credentials: DatabaseCredentials, run: (session: DatabaseSession) => Promise<T>): Promise<T> {
  const session = await OPEN[config.engine](config, credentials);
  try {
    return await run(session);
  } finally {
    await session.close().catch(() => undefined);
  }
}

const connect = async <T>(ctx: ConnectorContext, run: (session: DatabaseSession) => Promise<T>): Promise<T> =>
  withDatabase(ctx.source.config as unknown as DatabaseConfig, await ctx.credentials.get<DatabaseCredentials>(), run);

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  const config = ctx.source.config as unknown as DatabaseConfig;
  try {
    return await connect(ctx, async (session) => {
      const checks: HealthCheck[] = [{ id: "access", label: "Zugang", status: "green", message: `Angemeldet an ${await session.version()}, Datenbank ${config.database}.` }];
      checks.push(
        config.tls
          ? config.allowSelfSigned
            ? { id: "encryption", label: "Verschlüsselung", status: "yellow", message: "Verschlüsselt, das Zertifikat wird aber nicht geprüft." }
            : { id: "encryption", label: "Verschlüsselung", status: "green", message: "Verschlüsselt (TLS), Zertifikat geprüft." }
          : { id: "encryption", label: "Verschlüsselung", status: "yellow", message: "Unverschlüsselt: Alle gelesenen Daten gehen im Klartext durchs Netz." },
      );
      checks.push(
        (await session.canWrite())
          ? { id: "permissions", label: "Rechte", status: "red", message: "Mehr Rechte als vorgesehen: Der Datenbanknutzer darf schreiben. Bitte einen Nutzer anlegen, der nur lesen darf." }
          : { id: "permissions", label: "Rechte", status: "green", message: "Der Datenbanknutzer darf nur lesen." },
      );
      const hidden = (await session.hiddenTables?.()) ?? [];
      if (hidden.length) {
        const more = hidden.length > 5 ? ` und ${hidden.length - 5} weitere` : "";
        checks.push({
          id: "rls",
          label: "Zeilenschutz",
          status: "yellow",
          message: `Diese Tabellen liefern keine Zeilen, weil ihr Zeilenschutz (RLS) keine Richtlinie für den Datenbanknutzer hat: ${hidden.slice(0, 5).join(", ")}${more}.`,
        });
      }
      return checks;
    });
  } catch (error) {
    return [{ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  const config = ctx.source.config as unknown as DatabaseConfig;
  const tables = await connect(ctx, (session) => session.tables(MAX_OBJECTS));
  const objects: DiscoveredObject[] = [];
  const taken = new Set<string>();
  // Namen unterscheiden sich in Datenbanken auch nur in der Großschreibung oder einem Schrägstrich, in data-town nicht.
  const unique = (name: string, externalId: string) => {
    const result = taken.has(name.toLowerCase()) ? `${name} (${createHash("sha256").update(externalId).digest("hex").slice(0, 6)})` : name;
    taken.add(result.toLowerCase());
    return result;
  };
  const schemas = new Map<string, string>();
  for (const { schema } of tables) {
    if (schemas.has(schema)) continue;
    const externalId = `schema:${encodeURIComponent(schema)}`;
    const name = unique(config.engine === "postgresql" || config.engine === "supabase" ? `${config.root}/${nameSegment(schema)}` : config.root, externalId);
    schemas.set(schema, name);
    objects.push({ externalId, kind: "schema", name, metadata: { schema } });
  }
  for (const table of tables) {
    const externalId = `table:${encodeURIComponent(table.schema)}/${encodeURIComponent(table.name)}`;
    objects.push({
      externalId,
      kind: table.view ? "view" : "table",
      name: unique(`${schemas.get(table.schema)!}/${nameSegment(table.name)}`, externalId),
      metadata: { schema: table.schema, table: table.name },
      parentExternalId: `schema:${encodeURIComponent(table.schema)}`,
    });
  }
  return objects;
}

const isTable = (object: SourceObject) => object.kind === "table" || object.kind === "view";

function tableOf(target: ToolTarget): { object: SourceObject; ref: TableRef } {
  const object = (target as { object: SourceObject }).object;
  if (!isTable(object)) throw new UserFacingError(`${object.name} enthält Tabellen, ist aber selbst keine. Bitte eine Tabelle angeben, wie in database_list_tables.`);
  const meta = object.metadata as { schema: string; table: string };
  return { object, ref: { schema: meta.schema, name: meta.table } };
}

const engineOf = (ctx: ConnectorContext) => (ctx.source.config as unknown as DatabaseConfig).engine;
const tableParam = z.string().min(1).max(500).describe('Name der Tabelle wie in database_list_tables, z.B. "shop/public/artikel"');
const columnName = z.string().min(1).max(300);

const tools: ToolDefinition[] = [
  {
    name: "database_list_tables",
    actionId: "tables.list",
    title: "Datenbank: Tabellen auflisten",
    description: "Listet die Tabellen und Ansichten (bei MongoDB: Sammlungen), die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      return ("objects" in target ? target.objects : [target.object]).filter(isTable).map((object) => ({
        id: object.externalId,
        title: object.name,
        objectExternalId: object.externalId,
        text: `${object.kind === "view" ? "Ansicht" : "Tabelle"}: ${object.name}`,
      }));
    },
  },
  {
    name: "database_describe_table",
    actionId: "tables.describe",
    title: "Datenbank: Aufbau einer Tabelle",
    description: "Zeigt die Spalten einer freigegebenen Tabelle mit ihren Typen. Vor database_read_rows aufrufen. Bei MongoDB stammen die Felder aus einer Stichprobe.",
    objectParam: "table",
    inputSchema: { table: tableParam },
    async run(ctx, _input, target) {
      const { object, ref } = tableOf(target);
      const columns = await connect(ctx, (session) => session.columns(ref));
      return [
        {
          id: object.externalId,
          title: object.name,
          objectExternalId: object.externalId,
          text: columns.length ? columns.map((column) => `- ${column.name}: ${column.type}`).join("\n") : engineOf(ctx) === "mongodb" ? "(leere Sammlung)" : "(keine lesbaren Spalten)",
        },
      ];
    },
  },
  {
    name: "database_read_rows",
    actionId: "rows.read",
    title: "Datenbank: Zeilen lesen",
    description:
      "Liest Zeilen aus einer freigegebenen Tabelle, mit Spaltenauswahl, Filter und Sortierung. Alle Filter gelten zugleich (UND). Freies SQL gibt es nicht. " +
      "Nur die nötigen Spalten anfordern. Zum Weiterblättern offset erhöhen und dabei immer sortieren, sonst ist die Reihenfolge zufällig.",
    objectParam: "table",
    inputSchema: {
      table: tableParam,
      columns: z.array(columnName).max(200).optional().describe("Nur diese Spalten. Ohne Angabe alle"),
      filter: z
        .array(
          z.object({
            column: columnName,
            operator: z.enum(FILTER_OPERATORS).describe("contains sucht Text ohne Rücksicht auf Groß- und Kleinschreibung"),
            value: z.union([z.string().max(2000), z.number(), z.boolean()]).optional().describe("Entfällt bei is_null und not_null. Datum als JJJJ-MM-TT"),
          }),
        )
        .max(20)
        .optional(),
      sort: z.array(z.object({ column: columnName, direction: z.enum(["asc", "desc"]).default("asc") })).max(5).optional(),
      limit: z.number().int().min(1).max(MAX_ROWS).default(50).describe(`Höchstens so viele Zeilen (bis ${MAX_ROWS})`),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    async run(ctx, input, target) {
      const { object, ref } = tableOf(target);
      const query: RowQuery = {
        columns: input.columns as string[] | undefined,
        filter: (input.filter as Filter[] | undefined) ?? [],
        sort: (input.sort as RowQuery["sort"] | undefined) ?? [],
        limit: Number(input.limit ?? 50),
        offset: Number(input.offset ?? 0),
      };
      const { header, lines, more } = await connect(ctx, (session) => session.rows(ref, query));
      if (!lines.length) return [];
      const shown: string[] = [];
      let length = 0;
      for (const line of lines) {
        length += line.length;
        if (shown.length && length > MAX_TEXT) break;
        shown.push(line);
      }
      const rest = more || shown.length < lines.length;
      return [
        {
          id: object.externalId,
          title: object.name,
          objectExternalId: object.externalId,
          records: shown.length,
          text: [
            ...(header.length ? [`| ${header.join(" | ")} |`, `|${" --- |".repeat(header.length)}`] : []),
            ...shown,
            "",
            `Zeilen ${query.offset + 1} bis ${query.offset + shown.length}.${rest ? ` Es gibt weitere, weiter mit offset ${query.offset + shown.length}.` : ""}`,
          ].join("\n"),
        },
      ];
    },
  },
];

export const databaseConnector: Connector = {
  kind: "database",
  label: "Datenbank",
  actions: [
    { id: "tables.list", label: "Tabellen auflisten", level: "read" },
    { id: "tables.describe", label: "Aufbau einer Tabelle anzeigen", level: "read" },
    { id: "rows.read", label: "Zeilen lesen", level: "read" },
  ],
  tools,
  healthCheck,
  listObjects,
  maxAccessLevel: "read",
};

