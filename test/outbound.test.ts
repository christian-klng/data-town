import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openClickhouse } from "../src/connectors/database/clickhouse.js";
import { openMongo } from "../src/connectors/database/mongodb.js";
import { openMysql } from "../src/connectors/database/mysql.js";
import { openPostgres } from "../src/connectors/database/postgresql.js";
import type { DatabaseConfig, DatabaseEngine } from "../src/connectors/database/types.js";
import { openClient, probeServer } from "../src/connectors/imap/client.js";
import { httpsCertificate, NextcloudDav } from "../src/connectors/nextcloud/dav.js";
import type { ConnectorContext } from "../src/connectors/types.js";
import { createDb } from "../src/db/client.js";
import { verifySmtp } from "../src/notify/mailer.js";
import { BLOCKED_MESSAGE, installOutboundGuard, isBlockedError, verifyOutboundGuard } from "../src/safety/outbound.js";
import { TEST_DATABASE_URL } from "./helpers.js";

/** Betreute Instanzen verbinden sich nur mit öffentlichen Servern. Der Lauscher zählt, ob doch etwas ankommt. */

let hits = 0;
let port = 0;
let uninstall = () => {};
const server = net.createServer((socket) => {
  hits += 1;
  socket.on("error", () => undefined);
  socket.destroy();
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => {
  uninstall();
  uninstall = () => {};
  hits = 0;
});
afterAll(() => server.close());

function guard() {
  const installed = installOutboundGuard(TEST_DATABASE_URL);
  uninstall = installed.uninstall;
  return installed.databaseUrl;
}

const failure = (socket: net.Socket) =>
  new Promise<unknown>((resolve) => {
    socket.once("error", resolve);
    socket.once("connect", () => resolve("verbunden"));
  });
const message = (promise: Promise<unknown>) => promise.then(() => "verbunden", (error: Error) => error.message);

describe("Sperre interner Adressen", () => {
  it("lässt ohne betreuten Betrieb alles wie bisher", async () => {
    expect(await failure(net.connect({ host: "127.0.0.1", port }))).toBe("verbunden");
    await expect.poll(() => hits).toBe(1);
  });

  it("sperrt jede Schreibweise und jede Art zu verbinden", async () => {
    guard();
    // 127.1, dezimal und hexadezimal löst erst das Betriebssystem auf.
    for (const host of ["127.0.0.1", "localhost", "127.1", "2130706433", "0x7f000001", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0.0.0.0", "10.0.0.1", "172.18.0.2", "192.168.1.1", "169.254.169.254", "fe80::1%lo0", "fd00::1"]) {
      expect(isBlockedError(await failure(net.connect({ host, port }))), host).toBe(true);
    }
    expect(isBlockedError(await failure(net.connect(port)))).toBe(true);
    expect(isBlockedError(await failure(net.connect(port, "127.0.0.1")))).toBe(true);
    expect(isBlockedError(await failure(new net.Socket().connect(port, "127.0.0.1")))).toBe(true);
    expect(isBlockedError(await failure(new net.Socket().connect({ host: "127.0.0.1", port })))).toBe(true);
    expect(isBlockedError(await failure(net.connect("/var/run/docker.sock")))).toBe(true);
    expect(isBlockedError(await failure(tls.connect({ host: "127.0.0.1", port })))).toBe(true);
    expect(isBlockedError(await fetch(`http://127.0.0.1:${port}/`).catch((error: unknown) => error))).toBe(true);
    const request = http.get({ host: "127.0.0.1", port });
    expect(isBlockedError(await new Promise((resolve) => request.once("error", resolve)))).toBe(true);
    expect(hits).toBe(0);
  });

  it("prüft auch, was ein öffentlicher Name auflöst, und unterscheidet unbekannte Namen nicht", async () => {
    guard();
    const answers = (addresses: { address: string; family: number }[]) =>
      ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
        options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family)) as unknown as typeof dnsLookup;
    const connect = (addresses: { address: string; family: number }[]) => failure(net.connect({ host: "kunde.example", port, lookup: answers(addresses) }));
    expect(isBlockedError(await connect([{ address: "127.0.0.1", family: 4 }]))).toBe(true);
    expect(isBlockedError(await connect([{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }]))).toBe(true);
    const unknown = (await failure(net.connect({ host: "gibt-es-nicht.invalid", port }))) as Error;
    const internal = (await failure(net.connect({ host: "localhost", port }))) as Error;
    expect(unknown.message).toBe(internal.message);
    expect(hits).toBe(0);
  });

  it("lässt öffentliche Adressen durch", async () => {
    guard();
    const socket = net.connect({ host: "93.184.215.14", port: 443 });
    const error = await Promise.race([failure(socket), new Promise((resolve) => setTimeout(resolve, 300))]);
    socket.destroy();
    expect(isBlockedError(error)).toBe(false);
  });

  it("erreicht die eigene Datenbank nur über die geheime Adresse", async () => {
    const own = guard();
    const sql = createDb(own, { max: 1 });
    expect(await sql`select 1 as eins`).toEqual([{ eins: 1 }]);
    await sql.end();
    const direct = createDb(TEST_DATABASE_URL, { max: 1 });
    expect(await message(direct`select 1`)).toBe(BLOCKED_MESSAGE);
    await direct.end();
  });

  it("gilt für alle Datenbank-Treiber, mit verständlicher Meldung", async () => {
    guard();
    const open = { postgresql: openPostgres, mysql: openMysql, mariadb: openMysql, clickhouse: openClickhouse, mongodb: openMongo };
    await Promise.all(
      Object.entries(open).flatMap(([engine, connect]) =>
        [true, false].map(async (secure) => {
          const config = { engine: engine as DatabaseEngine, host: "127.0.0.1", port, database: "x", user: "x", tls: secure } as DatabaseConfig;
          expect(await message(connect(config, { password: "x" }).then((session: { version(): Promise<string> }) => session.version())), `${engine} ${secure}`).toBe(BLOCKED_MESSAGE);
        }),
      ),
    );
    expect(hits).toBe(0);
  }, 30_000);

  it("gilt für IMAP, SMTP, Nextcloud und Zertifikatsprüfung", async () => {
    guard();
    for (const security of ["tls", "starttls", "none"] as const) {
      expect((await probeServer({ host: "127.0.0.1", port, security })).error).toBe(BLOCKED_MESSAGE);
      for (const host of ["127.0.0.1", "localhost", "gibt-es-nicht.invalid"]) {
        const smtp = verifySmtp({ host, port, security, user: "", password: "", fromName: "x", fromAddress: "x@example.org" } as never);
        expect(await message(smtp), `${host} ${security}`).toBe(BLOCKED_MESSAGE);
      }
    }
    const imap = { source: { config: { host: "127.0.0.1", port, security: "none", mode: "app_password" } } } as never;
    expect(await message(openClient(imap, "a@example.org", "x"))).toBe(BLOCKED_MESSAGE);
    expect(await httpsCertificate(`https://127.0.0.1:${port}`)).toEqual({ error: BLOCKED_MESSAGE });
    const ctx = { source: { id: "x", config: { url: `http://127.0.0.1:${port}`, user: "x" } }, fetch } as unknown as ConnectorContext;
    expect(await message(new NextcloudDav(ctx).status())).toContain(BLOCKED_MESSAGE);
    expect(hits).toBe(0);
  }, 30_000);

  it("erkennt beim Start, ob die Sperre greift", async () => {
    await expect(verifyOutboundGuard()).rejects.toThrow("greift nicht");
    guard();
    await expect(verifyOutboundGuard()).resolves.toBeUndefined();
  });
});
