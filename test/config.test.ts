import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("setzt Standardwerte", () => {
    const config = loadConfig({ DATABASE_URL: "postgres://x" });
    expect(config).toMatchObject({ PORT: 3000, HOST: "0.0.0.0", APP_VERSION: "dev", LOG_LEVEL: "info" });
  });

  it("wandelt Zahlen aus Umgebungsvariablen um", () => {
    expect(loadConfig({ DATABASE_URL: "postgres://x", PORT: "8080" }).PORT).toBe(8080);
  });

  it("nennt fehlende Pflichtwerte", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it("lehnt ungültige Werte ab", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://x", PORT: "abc" })).toThrow(/PORT/);
  });
});
