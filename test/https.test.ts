import { afterAll, describe, expect, it } from "vitest";
import { buildOperator } from "../src/operator/operator.js";
import { buildServer } from "../src/web/server.js";
import { silentLogger, testDb, testDeps } from "./helpers.js";

const sql = testDb();
const app = buildServer(testDeps(sql, { PUBLIC_URL: undefined }), { uiDir: "/nicht/vorhanden" });
const PASSWORD = "betreiber-passwort-nur-fuer-tests";
const operator = buildOperator({
  instances: [{ name: "A", url: "https://a.example.de" }],
  password: PASSWORD,
  version: "1.0.0",
  logger: silentLogger,
});

afterAll(async () => {
  await app.close();
  await operator.app.close();
  await sql.end();
});

describe("HTTPS-Pflicht", () => {
  it("lehnt unverschlüsselte Anfragen auf allen Wegen ab", async () => {
    const requests = [
      { method: "GET", url: "/seite" },
      { method: "GET", url: "/health" },
      { method: "GET", url: "/.well-known/oauth-authorization-server" },
      { method: "POST", url: "/oauth/token" },
      { method: "POST", url: "/mcp/00000000-0000-0000-0000-000000000000" },
      { method: "OPTIONS", url: "/mcp/00000000-0000-0000-0000-000000000000" },
      { method: "POST", url: "/auth/login" },
    ] as const;
    for (const host of ["dt.firma.de", "192.168.1.10:3000", "localhost.firma.de"]) {
      for (const request of requests) {
        const response = await app.inject({ ...request, headers: { host } });
        expect(response.statusCode, `${host} ${request.url}`).toBe(403);
        expect(response.json()).toMatchObject({ error: "https_required" });
      }
    }
  });

  it("zeigt im Browser eine lesbare Seite", async () => {
    const response = await app.inject({ method: "GET", url: "/", headers: { host: "dt.firma.de", accept: "text/html,*/*" } });
    expect(response.statusCode).toBe(403);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("nur über HTTPS");
  });

  it("lässt Anfragen durch, die der Proxy per HTTPS angenommen hat", async () => {
    const headers = { host: "dt.firma.de", "x-forwarded-proto": "https" };
    expect((await app.inject({ method: "GET", url: "/seite", headers })).statusCode).toBe(200);
    const http = await app.inject({ method: "GET", url: "/seite", headers: { ...headers, "x-forwarded-proto": "http" } });
    expect(http.statusCode).toBe(403);
  });

  it("nimmt den eigenen Rechner aus", async () => {
    for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "dt.localhost"]) {
      expect((await app.inject({ method: "GET", url: "/seite", headers: { host } })).statusCode, host).toBe(200);
    }
  });

  it("gilt auch für die Betreiber-Sicht, vor der Passwortprüfung", async () => {
    const authorization = `Basic ${Buffer.from(`x:${PASSWORD}`).toString("base64")}`;
    const get = (headers: Record<string, string>) => operator.app.inject({ method: "GET", url: "/api/instances", headers });
    expect((await get({ host: "betrieb.firma.de", authorization })).json()).toMatchObject({ error: "https_required" });
    expect((await get({ host: "betrieb.firma.de", "x-forwarded-proto": "https", authorization })).statusCode).toBe(200);
  });
});
