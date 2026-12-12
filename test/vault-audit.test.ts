import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appendAudit, listAudit, stableStringify, verifyAuditChain } from "../src/audit/audit.js";
import { hasMfa } from "../src/auth/idp.js";
import { createVault } from "../src/crypto/vault.js";
import { migrate } from "../src/db/migrate.js";
import { resetDatabase, TEST_MASTER_KEY, testDb } from "./helpers.js";

describe("Tresor", () => {
  const vault = createVault(TEST_MASTER_KEY);

  it("verschlüsselt und entschlüsselt", () => {
    const encrypted = vault.encrypt("geheim äöü");
    expect(encrypted).toMatch(/^v1:/);
    expect(encrypted).not.toContain("geheim");
    expect(vault.decrypt(encrypted)).toBe("geheim äöü");
  });

  it("erzeugt bei gleichem Inhalt jedes Mal etwas anderes", () => {
    expect(vault.encrypt("x")).not.toBe(vault.encrypt("x"));
  });

  it("lässt sich mit einem anderen Hauptschlüssel nicht öffnen", () => {
    const other = createVault("ein-ganz-anderer-hauptschluessel-mit-genug-zeichen");
    expect(() => other.decrypt(vault.encrypt("x"))).toThrow(/Hauptschlüssel/);
  });

  it("erkennt manipulierte Einträge", () => {
    const [version, iv, tag, data] = vault.encrypt("geheim").split(":");
    const tampered = [version, iv, tag, Buffer.from("anders").toString("base64url")].join(":");
    expect(() => vault.decrypt(tampered)).toThrow();
    expect(data).toBeDefined();
  });

  it("lehnt zu kurze Hauptschlüssel ab", () => {
    expect(() => createVault("kurz")).toThrow();
  });
});

describe("zweiter Faktor (amr)", () => {
  it("erkennt MFA-Werte und ignoriert reine Passwort-Anmeldungen", () => {
    expect(hasMfa(["pwd", "mfa"])).toBe(true);
    expect(hasMfa(["otp"])).toBe(true);
    expect(hasMfa(["pwd"])).toBe(false);
    expect(hasMfa(undefined)).toBe(false);
    expect(hasMfa("mfa")).toBe(false);
  });
});

describe("Audit-Log", () => {
  const sql = testDb();

  beforeEach(async () => {
    await resetDatabase(sql);
    await migrate(sql);
  });

  afterAll(async () => {
    await sql.end();
  });

  it("bildet eine gültige Kette, auch bei gleichzeitigen Einträgen", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        appendAudit(sql, { category: "admin", action: "test", actorLabel: `t${i}`, details: { i, b: { y: 1, x: 2 } } }),
      ),
    );
    expect(await verifyAuditChain(sql)).toEqual({ ok: true, checked: 20, brokenAtId: null });
    const entries = await listAudit(sql, { limit: 5 });
    expect(entries).toHaveLength(5);
    expect(entries[0]!.id).toBeGreaterThan(entries[4]!.id);
  });

  it("verbietet Ändern und Löschen", async () => {
    await appendAudit(sql, { category: "admin", action: "test", actorLabel: "a" });
    await expect(sql`update audit_log set actor_label = 'b'`).rejects.toThrow(/nur erweiterbar/);
    await expect(sql`delete from audit_log`).rejects.toThrow(/nur erweiterbar/);
    await expect(sql`truncate audit_log`).rejects.toThrow(/nur erweiterbar/);
  });

  it("erkennt Manipulationen, selbst wenn jemand den Schutz in der Datenbank umgeht", async () => {
    for (const label of ["a", "b", "c"]) await appendAudit(sql, { category: "admin", action: "test", actorLabel: label });
    await sql`alter table audit_log disable trigger audit_log_no_update_delete`;
    const [second] = await sql<{ id: string }[]>`select id from audit_log order by id offset 1 limit 1`;
    await sql`update audit_log set actor_label = 'manipuliert' where id = ${second!.id}`;
    await sql`alter table audit_log enable trigger audit_log_no_update_delete`;

    const check = await verifyAuditChain(sql);
    expect(check.ok).toBe(false);
    expect(check.brokenAtId).toBe(Number(second!.id));
  });

  it("hasht unabhängig von der Reihenfolge der Schlüssel", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      stableStringify({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    );
  });
});
