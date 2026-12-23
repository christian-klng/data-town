import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const base = { DATABASE_URL: "postgres://x", DATA_TOWN_MASTER_KEY: "x".repeat(32) };

describe("loadConfig", () => {
  it("setzt Standardwerte", () => {
    const config = loadConfig(base);
    expect(config).toMatchObject({
      PORT: 3000,
      HOST: "0.0.0.0",
      APP_VERSION: "dev",
      LOG_LEVEL: "info",
      SESSION_HOURS: 12,
    });
    expect(config.PUBLIC_URL).toBeUndefined();
  });

  it("wandelt Zahlen aus Umgebungsvariablen um", () => {
    const config = loadConfig({ ...base, PORT: "8080", SESSION_HOURS: "8" });
    expect(config.PORT).toBe(8080);
    expect(config.SESSION_HOURS).toBe(8);
  });

  it("entfernt den Schrägstrich am Ende der öffentlichen Adresse und behandelt leere Werte als nicht gesetzt", () => {
    expect(loadConfig({ ...base, PUBLIC_URL: "https://dt.firma.de/" }).PUBLIC_URL).toBe("https://dt.firma.de");
    expect(loadConfig({ ...base, PUBLIC_URL: "" }).PUBLIC_URL).toBeUndefined();
  });

  it("verlangt für die öffentliche Adresse https, außer auf dem eigenen Rechner", () => {
    for (const url of ["http://dt.firma.de", "http://192.168.1.10:3000", "http://localhost.firma.de", "ftp://localhost"]) {
      expect(() => loadConfig({ ...base, PUBLIC_URL: url }), url).toThrow(/https:\/\//);
    }
    for (const url of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
      expect(loadConfig({ ...base, PUBLIC_URL: url }).PUBLIC_URL).toBe(url);
    }
  });

  it("nennt fehlende Pflichtwerte", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x" })).toThrow(/DATA_TOWN_MASTER_KEY/);
  });

  it("lehnt ungültige Werte ab", () => {
    expect(() => loadConfig({ ...base, PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, DATA_TOWN_MASTER_KEY: "zu-kurz" })).toThrow(/32 Zeichen/);
    expect(() => loadConfig({ ...base, DATA_TOWN_MASTER_KEY_OLD: "zu-kurz" })).toThrow(/DATA_TOWN_MASTER_KEY_OLD/);
    expect(loadConfig({ ...base, DATA_TOWN_MASTER_KEY_OLD: "" }).DATA_TOWN_MASTER_KEY_OLD).toBeUndefined();
  });
});
