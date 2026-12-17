import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { buildServer } from "../src/web/server.js";
import { startWorker } from "../src/worker/worker.js";
import { resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

const sql = testDb();
const deps = testDeps(sql);
const app = buildServer(deps, { uiDir: "/nicht/vorhanden" });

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
      database: { ok: true, schemaVersion: 12 },
      worker: { ok: false, lastSeen: null },
      pgvector: true,
    });
  });

  it("meldet 'ok', sobald der Worker ein Lebenszeichen gibt, und räumt beim Beenden auf", async () => {
    const worker = await startWorker({ sql, config: deps.config, logger: silentLogger, vault: deps.vault });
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
    const brokenSql = createDb("postgres://nobody:wrong@127.0.0.1:1/none", { max: 1 });
    const broken = buildServer(testDeps(brokenSql), { uiDir: "/nicht/vorhanden" });
    const response = await broken.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: "down", database: { ok: false } });
    await broken.close();
  });
});

describe("Oberfläche", () => {
  it("liefert für unbekannte Seiten die Oberfläche (hier den Hinweis ohne Build) mit Version", async () => {
    const response = await app.inject({ method: "GET", url: "/admin/nutzer" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("1.2.3-test");
  });

  it("liefert für unbekannte Schnittstellen und fehlende Bundle-Dateien 404", async () => {
    for (const url of ["/api/gibt-es-nicht", "/auth/gibt-es-nicht", "/assets/alt-123.js"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
