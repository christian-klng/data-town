import { Binary, Decimal128, Long, MongoClient, ObjectId, type Document, type Filter as MongoFilter } from "mongodb";
import { UserFacingError } from "../types.js";
import { CONNECT_TIMEOUT_MS, databaseError, filterValue, MAX_CELL, MAX_TEXT, QUERY_TIMEOUT_MS, rootCode, type Column, type ErrorKind, type Filter, type OpenDatabase } from "./types.js";

/** MongoDB: Sammlungen statt Tabellen, Dokumente statt Zeilen. Felder dürfen verschachtelt sein („adresse.ort“). */

/** Aus so vielen Dokumenten liest data-town den Aufbau einer Sammlung ab. */
const SAMPLE = 100;
const MAX_DEPTH = 3;
const MAX_FIELDS = 300;

function errorKind(error: unknown): ErrorKind | null {
  const code = (error as { code?: unknown }).code;
  if (code === 18 || code === 8000) return "auth";
  if (code === 13) return "denied";
  if (code === 50) return "timeout";
  if (code === 26) return "missing";
  return null;
}

/** Nur Feldnamen, nie Operatoren. */
function field(name: string): string {
  if (!name || name.includes("\0") || name.split(".").some((part) => !part || part.startsWith("$"))) {
    throw new UserFacingError(`„${name}“ ist kein gültiger Feldname.`);
  }
  return name;
}

/**
 * Ein Wert aus JSON kann in MongoDB als Text, Zahl, Datum oder ObjectId gespeichert sein, und verglichen wird nur
 * innerhalb eines Typs. Deshalb alle Lesarten, die passen.
 */
function readings(value: string | number | boolean): unknown[] {
  if (typeof value !== "string") return [value];
  const all: unknown[] = [value];
  if (/^[0-9a-f]{24}$/i.test(value)) all.push(new ObjectId(value));
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/.test(value) && !Number.isNaN(Date.parse(value))) all.push(new Date(value));
  if (/^-?\d{1,15}(\.\d+)?$/.test(value)) all.push(Number(value));
  else if (/^-?\d{16,18}$/.test(value)) all.push(Long.fromString(value));
  return all;
}

const RANGE = { "<": "$lt", "<=": "$lte", ">": "$gt", ">=": "$gte" } as const;

function condition(filter: Filter): MongoFilter<Document> {
  const name = field(filter.column);
  if (filter.operator === "is_null") return { [name]: null };
  if (filter.operator === "not_null") return { [name]: { $ne: null } };
  const text = filterValue(filter);
  if (filter.operator === "contains") return { [name]: { $regex: text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"), $options: "i" } };
  const values = readings(filter.value!);
  if (filter.operator === "=") return { [name]: { $in: values } };
  if (filter.operator === "!=") return { [name]: { $nin: values } };
  const operator = RANGE[filter.operator];
  return { $or: values.map((value) => ({ [name]: { [operator]: value } })) };
}

function plain(value: unknown, depth = 0): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > MAX_CELL ? `${value.slice(0, MAX_CELL)}…` : value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof Binary) return value.sub_type === Binary.SUBTYPE_UUID ? value.toUUID().toString() : `(binär, ${value.length()} Bytes)`;
  if (value instanceof ObjectId || value instanceof Decimal128 || value instanceof Long) return value.toString();
  if (typeof value === "bigint") return value.toString();
  if (depth > 20) return "…";
  if (Array.isArray(value)) return value.map((entry) => plain(entry, depth + 1));
  return Object.fromEntries(Object.entries(value as object).filter(([key]) => key !== "_bsontype").map(([key, entry]) => [key, plain(entry, depth + 1)]));
}

function typeName(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (typeof value === "object") return ((value as { _bsontype?: string })._bsontype ?? "object").toLowerCase();
  return typeof value;
}

/** Der Treiber versucht es bis zum Zeitlimit immer wieder. Bei einer einzelnen Adresse zählt schon der erste Fehler. */
async function connectOnce(client: MongoClient, srv: boolean): Promise<void> {
  if (srv) return void (await client.connect());
  const failed = new Promise<never>((_, reject) => client.once("serverHeartbeatFailed", (event) => reject(event.failure)));
  const connected = client.connect();
  connected.catch(() => undefined);
  failed.catch(() => undefined);
  try {
    await Promise.race([connected, failed]);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export const openMongo: OpenDatabase = async (config, credentials) => {
  const fail = (error: unknown): Error => {
    if (error instanceof UserFacingError) return error;
    const kind = errorKind(error);
    // Bei der Auswahl des Servers steckt der eigentliche Grund in der Beschreibung der Server.
    const servers = (error as { reason?: { servers?: Map<string, { error?: unknown }> } }).reason?.servers;
    const inner = servers ? [...servers.values()].map((server) => server.error).find(Boolean) : undefined;
    const code = rootCode(inner) ?? rootCode(error) ?? (error as { code?: number }).code ?? (error as Error).name;
    return databaseError(kind, config.tls && inner && !rootCode(inner) ? "EPROTO" : code);
  };
  const host = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
  let client: MongoClient;
  try {
    client = new MongoClient(config.srv ? `mongodb+srv://${host}/` : `mongodb://${host}:${config.port ?? 27017}/`, {
      ...(config.user ? { auth: { username: config.user, password: credentials.password }, authSource: config.authDatabase || "admin" } : {}),
      tls: config.tls,
      ...(config.tls && config.allowSelfSigned ? { tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true } : {}),
      // Eine einzelne Adresse wird genau so angesprochen, auch als Teil eines Replica Sets.
      ...(config.srv ? {} : { directConnection: true }),
      readPreference: "secondaryPreferred",
      appName: "data-town",
      maxPoolSize: 1,
      serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
      connectTimeoutMS: CONNECT_TIMEOUT_MS,
      socketTimeoutMS: QUERY_TIMEOUT_MS + 5_000,
      retryReads: false,
    });
    await connectOnce(client, config.srv === true);
  } catch (error) {
    throw fail(error);
  }
  const db = client.db(config.database);
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw fail(error);
    }
  };
  return {
    version: () => guard(async () => `MongoDB ${String((await db.command({ buildInfo: 1 })).version)}`),
    canWrite: () =>
      guard(async () => {
        const { authInfo } = await db.command({ connectionStatus: 1, showPrivileges: true });
        // Ohne Anmeldung gilt: Verlangt der Server keine, darf jeder alles.
        if (!authInfo.authenticatedUsers?.length) return true;
        return ((authInfo.authenticatedUserPrivileges ?? []) as { actions: string[] }[]).some((entry) =>
          entry.actions.some((action) => /^(anyAction|insert|update|remove|drop.*|create.*|grantRole|renameCollection.*)$/.test(action)),
        );
      }),
    tables: (max) =>
      guard(async () =>
        (await db.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray())
          .filter((entry) => !entry.name.startsWith("system."))
          .map((entry) => ({ schema: config.database, name: entry.name, view: entry.type === "view" }))
          .sort((a, b) => (a.name < b.name ? -1 : 1))
          .slice(0, max),
      ),
    columns: (table) =>
      guard(async () => {
        const types = new Map<string, Set<string>>();
        const visit = (document: Document, prefix: string, depth: number) => {
          for (const [key, value] of Object.entries(document)) {
            const name = `${prefix}${key}`;
            if (!types.has(name) && types.size >= MAX_FIELDS) continue;
            const type = typeName(value);
            types.set(name, (types.get(name) ?? new Set()).add(type));
            if (type === "object" && depth < MAX_DEPTH) visit(value as Document, `${name}.`, depth + 1);
          }
        };
        for await (const document of db.collection(table.name).find({}, { limit: SAMPLE, batchSize: 20, maxTimeMS: QUERY_TIMEOUT_MS })) visit(document, "", 1);
        return [...types].map(([name, found]): Column => ({ name, type: [...found].sort().join(" oder ") }));
      }),
    rows: (table, query) =>
      guard(async () => {
        const columns = query.columns?.map(field);
        const cursor = db.collection(table.name).find(query.filter.length ? { $and: query.filter.map(condition) } : {}, {
          ...(columns?.length ? { projection: { ...(columns.includes("_id") ? {} : { _id: 0 }), ...Object.fromEntries(columns.map((name) => [name, 1])) } } : {}),
          ...(query.sort.length ? { sort: query.sort.map((entry): [string, 1 | -1] => [field(entry.column), entry.direction === "desc" ? -1 : 1]) } : {}),
          skip: query.offset,
          limit: query.limit + 1,
          batchSize: 20,
          maxTimeMS: QUERY_TIMEOUT_MS,
        });
        const lines: string[] = [];
        let more = false;
        let length = 0;
        for await (const document of cursor) {
          // Dokumente können groß sein: aufhören, sobald die Antwort voll ist.
          if (lines.length >= query.limit || length > MAX_TEXT) {
            more = true;
            break;
          }
          const line = JSON.stringify(plain(document));
          length += line.length;
          lines.push(line);
        }
        return { header: [], lines, more };
      }),
    close: () => client.close(),
  };
};
