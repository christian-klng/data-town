import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { Decimal128, MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import postgres from "postgres";
import { DATABASE_ENGINES, type DatabaseEngine as AnyEngine } from "../src/connectors/database/types.js";
import { TEST_DATABASE_URL } from "./helpers.js";

/**
 * Echte Test-Datenbanken für die Quelle „Datenbank“, aus dev/docker-compose.yml (Profil „databases“) bzw. den Diensten
 * der CI. Jede bekommt dieselben Tabellen und zwei Nutzer: „dt_leser“ darf nur lesen, „dt_schreiber“ auch schreiben.
 * Alle Zugangsdaten sind reine Testwerte.
 */

/** Supabase ist PostgreSQL und hat keinen eigenen Test-Server. */
export type DatabaseEngine = Exclude<AnyEngine, "supabase">;
export const ENGINES = DATABASE_ENGINES.filter((engine): engine is DatabaseEngine => engine !== "supabase");

export const DB_PASSWORD = "leser_test_pw'\"\\ü";
const ROOT = "db_dev_root";
const DB = "dt_shop";
const pgUrl = new URL(TEST_DATABASE_URL);
const port = (name: string, fallback: number) => Number(process.env[`TEST_${name}_PORT`] ?? fallback);

export const TARGETS: Record<DatabaseEngine, { port: number; table: (name: string) => string }> = {
  postgresql: { port: Number(pgUrl.port || 5432), table: (name) => `${DB}/public/${name}` },
  mysql: { port: port("MYSQL", 33061), table: (name) => `${DB}/${name}` },
  mariadb: { port: port("MARIADB", 33062), table: (name) => `${DB}/${name}` },
  clickhouse: { port: port("CLICKHOUSE", 18123), table: (name) => `${DB}/${name}` },
  mongodb: { port: port("MONGODB", 27018), table: (name) => `${DB}/${name}` },
};

/** Artikel: Nummer, Name, Preis, aktiv, angelegt, Notiz. Die Zeichen im Namen prüfen Maskierung und Ausgabe. */
export const ARTICLES: [number, string, string, boolean, string, string | null][] = [
  [1, "Schraube", "0.10", true, "2026-01-05 08:00:00", null],
  [2, "Mutter 100%", "0.20", true, "2026-02-05 08:00:00", "a|b\nzweite Zeile"],
  [3, "O'Brien \\ Hammer", "19.90", false, "2026-03-05 08:00:00", "Rabatt_1"],
  [4, "Säge", "25.00", true, "2026-04-05 08:00:00", null],
];
const LONG = "x".repeat(5_000);

async function preparePostgres(): Promise<void> {
  const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await admin.unsafe(`drop database if exists ${DB} with (force)`);
  for (const role of ["dt_leser", "dt_schreiber"]) {
    await admin.unsafe(`drop role if exists ${role}`);
    await admin.unsafe(`create role ${role} login password ${`E'${DB_PASSWORD.replace(/[\\']/g, "\\$&")}'`}`);
  }
  await admin.unsafe(`create database ${DB}`);
  await admin.end();
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${DB}`;
  const sql = postgres(url.href, { max: 1, onnotice: () => {} });
  await sql.unsafe(`
    create table artikel (id bigint primary key, name varchar(100), preis numeric(10,2), aktiv boolean, angelegt timestamp, notiz text, bild bytea);
    create table kunden (id int, name text);
    create table "Kunden" (id int);
    create table geheim (id int);
    create schema lager;
    create table lager."Regal/Fach" (id int);
    create view artikel_ansicht as select id, name from artikel;
    insert into kunden values (1, 'Erika Musterfrau');
    insert into lager."Regal/Fach" values (7);
    grant usage on schema lager to dt_leser, dt_schreiber;
    grant select on artikel, kunden, "Kunden", artikel_ansicht, lager."Regal/Fach" to dt_leser, dt_schreiber;
    grant insert on kunden to dt_schreiber;`);
  // Zeilenschutz: ohne Richtlinie, nur für eine andere Rolle, passend. Und ein Schema, wie es Supabase mitbringt.
  await sql.unsafe(`
    create schema rls;
    create schema auth;
    create table auth.users (id int);
    grant usage on schema rls, auth to dt_schreiber;
    grant select, insert on auth.users to dt_schreiber;
    create table rls.ohne (id int);
    create table rls.fremd (id int);
    create table rls.passend (id int);
    alter table rls.ohne enable row level security;
    alter table rls.fremd enable row level security;
    alter table rls.passend enable row level security;
    create policy p on rls.fremd for select to dt_leser using (true);
    create policy p on rls.passend for select to dt_schreiber using (true);
    insert into rls.ohne values (1);
    insert into rls.passend values (1);
    grant select on all tables in schema rls to dt_schreiber;`);
  for (const row of ARTICLES) await sql`insert into artikel values (${row[0]}, ${row[1]}, ${row[2]}, ${row[3]}, ${row[4]}::text::timestamp, ${row[5]}, ${Buffer.from("PNG")})`;
  await sql`update artikel set notiz = ${LONG} where id = 4`;
  await sql.end();
}

async function prepareMysql(engine: "mysql" | "mariadb"): Promise<void> {
  const db = await mysql.createConnection({ host: "127.0.0.1", port: TARGETS[engine].port, user: "root", password: ROOT, charset: "utf8mb4" });
  await db.query(`drop database if exists ${DB}`);
  await db.query(`create database ${DB}`);
  await db.query(`use ${DB}`);
  await db.query("create table artikel (id bigint primary key, name varchar(100), preis decimal(10,2), aktiv boolean, angelegt datetime, notiz text, bild blob)");
  await db.query("create table kunden (id int, name text)");
  await db.query("create table geheim (id int)");
  await db.query("create view artikel_ansicht as select id, name from artikel");
  await db.query("insert into kunden values (1, 'Erika Musterfrau')");
  for (const row of ARTICLES) await db.query("insert into artikel values (?, ?, ?, ?, ?, ?, ?)", [...row, Buffer.from("PNG")]);
  await db.query("update artikel set notiz = ? where id = 4", [LONG]);
  for (const user of ["dt_leser", "dt_schreiber"]) {
    await db.query(`drop user if exists ${user}`);
    await db.query(`create user ${user} identified by ?`, [DB_PASSWORD]);
    for (const table of ["artikel", "kunden", "artikel_ansicht"]) await db.query(`grant select on ${DB}.${table} to ${user}`);
  }
  await db.query(`grant insert on ${DB}.kunden to dt_schreiber`);
  await db.end();
}

async function prepareClickhouse(): Promise<void> {
  const run = async (query: string) => {
    const response = await fetch(`http://127.0.0.1:${TARGETS.clickhouse.port}/`, { method: "POST", headers: { "x-clickhouse-user": "root", "x-clickhouse-key": ROOT }, body: query });
    if (!response.ok) throw new Error(await response.text());
  };
  const text = (value: string) => `'${value.replace(/[\\']/g, "\\$&")}'`;
  await run(`drop database if exists ${DB}`);
  await run(`create database ${DB}`);
  await run(`create table ${DB}.artikel (id Int64, name String, preis Decimal(10,2), aktiv Bool, angelegt DateTime('UTC'), notiz Nullable(String)) engine = MergeTree order by id`);
  await run(`create table ${DB}.kunden (id Int32, name String) engine = MergeTree order by id`);
  await run(`create table ${DB}.geheim (id Int32) engine = MergeTree order by id`);
  await run(`create view ${DB}.artikel_ansicht as select id, name from ${DB}.artikel`);
  await run(`insert into ${DB}.kunden values (1, 'Erika Musterfrau')`);
  await run(
    `insert into ${DB}.artikel values ${ARTICLES.map(([id, name, price, active, at, note]) => `(${id}, ${text(name)}, ${price}, ${active}, '${at}', ${id === 4 ? text(LONG) : note === null ? "null" : text(note)})`).join(", ")}`,
  );
  for (const user of ["dt_leser", "dt_schreiber", "dt_fest"]) {
    await run(`drop user if exists ${user}`);
    await run(`create user ${user} identified by ${text(DB_PASSWORD)}${user === "dt_fest" ? " settings readonly = 1" : ""}`);
    for (const table of ["artikel", "kunden", "artikel_ansicht"]) await run(`grant select on ${DB}.${table} to ${user}`);
  }
  await run(`grant insert on ${DB}.kunden to dt_schreiber`);
}

async function prepareMongo(): Promise<void> {
  const client = await new MongoClient(`mongodb://root:${ROOT}@127.0.0.1:${TARGETS.mongodb.port}/?directConnection=true`).connect();
  const db = client.db(DB);
  await db.dropDatabase();
  await db.collection("artikel").insertMany(
    ARTICLES.map(([id, name, price, active, at, note]) => ({ id, name, preis: Decimal128.fromString(price), aktiv: active, angelegt: new Date(`${at.replace(" ", "T")}Z`), notiz: id === 4 ? LONG : note, masse: { laenge: id * 10 } })),
  );
  await db.collection("kunden").insertOne({ id: 1, name: "Erika Musterfrau" });
  await db.collection("geheim").insertOne({ id: 1 });
  await db.createCollection("artikel_ansicht", { viewOn: "artikel", pipeline: [{ $project: { id: 1, name: 1 } }] });
  const admin = client.db("admin");
  for (const user of ["dt_leser", "dt_schreiber"]) {
    await admin.command({ dropUser: user }).catch(() => undefined);
    await admin.command({ dropRole: user }).catch(() => undefined);
    const privileges = ["artikel", "kunden", "artikel_ansicht"].map((collection) => ({ resource: { db: DB, collection }, actions: ["find"] }));
    if (user === "dt_schreiber") privileges[1]!.actions.push("insert");
    await admin.command({ createRole: user, privileges, roles: [] });
    await admin.command({ createUser: user, pwd: DB_PASSWORD, roles: [user] });
  }
  await client.close();
}

export async function prepare(engine: DatabaseEngine): Promise<void> {
  if (engine === "postgresql") return preparePostgres();
  if (engine === "clickhouse") return prepareClickhouse();
  if (engine === "mongodb") return prepareMongo();
  return prepareMysql(engine);
}

/** Läuft die Datenbank? Lokal werden ihre Tests sonst übersprungen, in der CI nie. */
export async function available(engine: DatabaseEngine): Promise<boolean> {
  if (process.env.CI) return true;
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: TARGETS[engine].port, timeout: 1_000 });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => done(true)).once("error", () => done(false)).once("timeout", () => done(false));
  });
}

/** Selbst signiertes Zertifikat und davor geschaltetes TLS, für Server, die im Test keins anbieten. */
export async function startTlsProxy(engine: "postgresql" | "clickhouse" | "mongodb"): Promise<{ port: number; certificate: string; close(): Promise<void> }> {
  const dir = mkdtempSync(path.join(tmpdir(), "data-town-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`], { stdio: "ignore" });
  const context = tls.createSecureContext({ key: readFileSync(`${dir}/key.pem`), cert: readFileSync(`${dir}/cert.pem`) });
  const sockets = new Set<net.Socket>();
  const forward = (socket: net.Socket) => {
    const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
    const upstream = net.connect({ host: "127.0.0.1", port: TARGETS[engine].port });
    secure.pipe(upstream).pipe(secure);
    for (const [one, other] of [[secure, upstream], [upstream, secure]] as const) one.on("error", () => other.destroy()).on("close", () => other.destroy());
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined).on("close", () => sockets.delete(socket));
    if (engine !== "postgresql") return forward(socket);
    // PostgreSQL fragt erst im Klartext nach TLS.
    socket.once("data", () => {
      socket.write("S");
      forward(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    certificate: readFileSync(`${dir}/cert.pem`, "utf8"),
    port: (server.address() as net.AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
