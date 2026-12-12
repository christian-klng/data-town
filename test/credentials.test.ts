import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hashPassword, passwordProblem, verifyPassword } from "../src/auth/passwords.js";
import { base32Decode, base32Encode, totpCode, verifyTotp } from "../src/auth/totp.js";
import { migrate } from "../src/db/migrate.js";
import { resetDatabase, testDb } from "./helpers.js";

describe("Passwörter", () => {
  it("prüft richtige und falsche Passwörter", async () => {
    const hash = await hashPassword("ein langes Passwort äöü");
    expect(hash).toMatch(/^scrypt\$16\$8\$1\$/);
    expect(hash).not.toContain("Passwort");
    expect(await verifyPassword("ein langes Passwort äöü", hash)).toBe(true);
    expect(await verifyPassword("ein langes Passwort aou", hash)).toBe(false);
  });

  it("erzeugt bei gleichem Passwort unterschiedliche Hashes", async () => {
    expect(await hashPassword("gleiches Passwort 123")).not.toBe(await hashPassword("gleiches Passwort 123"));
  });

  it("lehnt Konten ohne Passwort und kaputte Hashes ab", async () => {
    expect(await verifyPassword("irgendwas", null)).toBe(false);
    expect(await verifyPassword("irgendwas", "md5$abc")).toBe(false);
  });

  it("verlangt mindestens 12 Zeichen", () => {
    expect(passwordProblem("kurz")).toMatch(/12 Zeichen/);
    expect(passwordProblem("genau12zeich")).toBeNull();
    expect(passwordProblem("x".repeat(201))).toMatch(/höchstens/);
  });
});

describe("TOTP (RFC 6238)", () => {
  // Testschlüssel aus RFC 6238, Anhang B: ASCII "12345678901234567890".
  const secret = base32Encode(Buffer.from("12345678901234567890"));

  it("kodiert Base32 hin und zurück", () => {
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").toString()).toBe("12345678901234567890");
  });

  it("liefert die Codes aus dem Standard", () => {
    expect(totpCode(secret, Math.floor(59 / 30), 8)).toBe("94287082");
    expect(totpCode(secret, Math.floor(1111111109 / 30), 8)).toBe("07081804");
    expect(totpCode(secret, Math.floor(1234567890 / 30), 8)).toBe("89005924");
    expect(totpCode(secret, Math.floor(1234567890 / 30))).toBe("005924");
  });

  it("akzeptiert den benachbarten Zeitschritt, aber keinen Code zweimal", () => {
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    const code = totpCode(secret, step);
    expect(verifyTotp(secret, code, null, now)).toEqual({ ok: true, step });
    expect(verifyTotp(secret, code, step, now)).toEqual({ ok: false });
    expect(verifyTotp(secret, totpCode(secret, step - 1), null, now)).toEqual({ ok: true, step: step - 1 });
    expect(verifyTotp(secret, totpCode(secret, step + 1), step, now)).toEqual({ ok: true, step: step + 1 });
    expect(verifyTotp(secret, totpCode(secret, step + 2), null, now)).toEqual({ ok: false });
    expect(verifyTotp(secret, "12345", null, now)).toEqual({ ok: false });
  });
});

describe("Migration 0003: von IdP-Konten zu eigenen Konten", () => {
  const sql = testDb();

  afterAll(async () => {
    await sql.end();
  });

  it("behält Nutzer mit E-Mail, entfernt die übrigen und öffnet die Einrichtung neu", async () => {
    await resetDatabase(sql);
    const repoDir = path.resolve(import.meta.dirname, "../migrations");
    const oldDir = await mkdtemp(path.join(tmpdir(), "data-town-m0002-"));
    for (const file of ["0001_init.sql", "0002_identity_and_audit.sql"]) {
      await copyFile(path.join(repoDir, file), path.join(oldDir, file));
    }
    await migrate(sql, { dir: oldDir });

    await sql`insert into users (issuer, subject, email, display_name, role) values
      ('https://idp', 'a', 'anna@firma.test', 'Anna', 'admin'),
      ('https://idp', 'b', null, 'Ohne Mail', 'mitarbeiter')`;
    await sql`update setup_state set completed_at = now()`;

    await migrate(sql);

    const users = await sql<{ email: string; role: string; password_hash: string | null }[]>`
      select email, role, password_hash from users`;
    expect(users).toEqual([{ email: "anna@firma.test", role: "admin", password_hash: null }]);
    const [state] = await sql<{ completed_at: Date | null }[]>`select completed_at from setup_state`;
    expect(state!.completed_at).toBeNull();
    const tables = await sql<{ name: string }[]>`
      select table_name as name from information_schema.tables where table_name in ('idp_config', 'oidc_login_requests')`;
    expect(tables).toHaveLength(0);
  });
});
