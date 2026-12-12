import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { startWorker } from "../src/worker/worker.js";
import { resetDatabase, silentLogger, testDb } from "./helpers.js";

const sql = testDb();
const config = { APP_VERSION: "1.2.3-test", WORKER_HEARTBEAT_SECONDS: 30 };
const app = buildServer({ sql, config, logger: silentLogger });

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("GET /health", () => {
  it("meldet 'degraded', solange kein Worker läuft", async () => {
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "degraded",
      version: "1.2.3-test",
      database: { ok: true, schemaVersion: 1 },
      worker: { ok: false, lastSeen: null },
      pgvector: true,
    });
  });

  it("meldet 'ok', sobald der Worker ein Lebenszeichen gibt, und räumt beim Beenden auf", async () => {
    const worker = await startWorker({ sql, config, logger: silentLogger });
    try {
      const response = await app.inject({ method: "GET", url: "/health" });
      expect(response.json()).toMatchObject({ status: "ok", worker: { ok: true } });
    } finally {
      await worker.stop();
    }
    const [row] = await sql<{ count: number }[]>`select count(*)::int as count from worker_heartbeat`;
    expect(row?.count).toBe(0);
  });

  it("meldet 'down' mit Status 503, wenn die Datenbank fehlt", async () => {
    const broken = buildServer({
      sql: (await import("../src/db/client.js")).createDb("postgres://nobody:wrong@127.0.0.1:1/none", { max: 1 }),
      config,
      logger: silentLogger,
    });
    const response = await broken.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: "down", database: { ok: false } });
    await broken.close();
  });
});

describe("GET /", () => {
  it("zeigt die Version", async () => {
    const response = await app.inject({ method: "GET", url: "/" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("1.2.3-test");
  });
});
