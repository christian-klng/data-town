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
      ALLOW_INSECURE_IDP: false,
    });
    expect(config.PUBLIC_URL).toBeUndefined();
  });

  it("wandelt Zahlen und Schalter aus Umgebungsvariablen um", () => {
    const config = loadConfig({ ...base, PORT: "8080", ALLOW_INSECURE_IDP: "true" });
    expect(config.PORT).toBe(8080);
    expect(config.ALLOW_INSECURE_IDP).toBe(true);
  });

  it("entfernt den Schrägstrich am Ende der öffentlichen Adresse und behandelt leere Werte als nicht gesetzt", () => {
    expect(loadConfig({ ...base, PUBLIC_URL: "https://dt.firma.de/" }).PUBLIC_URL).toBe("https://dt.firma.de");
    expect(loadConfig({ ...base, PUBLIC_URL: "" }).PUBLIC_URL).toBeUndefined();
  });

  it("nennt fehlende Pflichtwerte", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: "postgres://x" })).toThrow(/DATA_TOWN_MASTER_KEY/);
  });

  it("lehnt ungültige Werte ab", () => {
    expect(() => loadConfig({ ...base, PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...base, DATA_TOWN_MASTER_KEY: "zu-kurz" })).toThrow(/32 Zeichen/);
  });
});
