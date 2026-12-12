import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { testDb, testDeps } from "./helpers.js";

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let uiDir: string;

beforeAll(async () => {
  uiDir = await mkdtemp(path.join(tmpdir(), "data-town-ui-"));
  await mkdir(path.join(uiDir, "assets"));
  await writeFile(path.join(uiDir, "index.html"), "<!doctype html><title>UI</title>");
  await writeFile(path.join(uiDir, "assets", "app-1.js"), "console.log(1)");
  app = buildServer(testDeps(sql), { uiDir });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Auslieferung der Oberfläche", () => {
  it("liefert Bundle-Dateien mit passendem Typ, auch wenn sie erst nach dem Start entstehen", async () => {
    const first = await app.inject({ method: "GET", url: "/assets/app-1.js" });
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toContain("javascript");

    await writeFile(path.join(uiDir, "assets", "app-2.js"), "console.log(2)");
    const later = await app.inject({ method: "GET", url: "/assets/app-2.js" });
    expect(later.statusCode).toBe(200);
    expect(later.headers["content-type"]).toContain("javascript");
  });

  it("liefert für Seiten der Oberfläche die index.html", async () => {
    for (const url of ["/", "/protokoll", "/admin/nutzer?x=1"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(200);
      expect(response.body, url).toContain("<title>UI</title>");
    }
  });

  it("antwortet bei fehlenden Bundle-Dateien und unbekannten Schnittstellen mit 404", async () => {
    for (const url of ["/assets/alt.js", "/api/unbekannt", "/auth/unbekannt"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});
