import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { listAudit, verifyAuditChain } from "../src/audit/audit.js";
import { rotateMasterKey } from "../src/crypto/rotate.js";
import { createVault } from "../src/crypto/vault.js";
import { migrate } from "../src/db/migrate.js";
import { resetDatabase, silentLogger, TEST_MASTER_KEY, testDb } from "./helpers.js";

const previous = createVault(TEST_MASTER_KEY);
const vault = createVault("neuer-hauptschluessel-nur-fuer-automatische-tests");

describe("Wechsel des Hauptschlüssels", () => {
  const sql = testDb();
  const rotate = () => rotateMasterKey({ sql, logger: silentLogger, vault, previous });
  const source = async (name: string, encrypted: string | null) => {
    await sql`insert into sources (kind, name, credentials_enc) values ('github', ${name}, ${encrypted})`;
  };
  const stored = async (name: string) =>
    (await sql<{ value: string }[]>`select credentials_enc as value from sources where name = ${name}`)[0]!.value;

  beforeEach(async () => {
    await resetDatabase(sql);
    await migrate(sql);
  });
  afterAll(() => sql.end());

  it("findet alle Tresor-Spalten am Namen", async () => {
    const rows = await sql<{ name: string }[]>`
      select table_name || '.' || column_name as name from information_schema.columns
      where table_schema = 'public' and column_name like '%\\_enc' order by 1`;
    expect(rows.map((row) => row.name)).toEqual([
      "notification_settings.sms_api_key_enc",
      "notification_settings.smtp_password_enc",
      "oauth_source_states.secrets_enc",
      "source_accounts.secret_enc",
      "sources.credentials_enc",
      "users.totp_pending_enc",
      "users.totp_secret_enc",
    ]);
  });

  it("verschlüsselt alte Einträge um, lässt neue und leere in Ruhe und protokolliert es", async () => {
    await source("alt", previous.encrypt("zugang-alt"));
    const current = vault.encrypt("zugang-neu");
    await source("neu", current);
    await source("leer", null);
    await sql`update notification_settings set smtp_password_enc = ${previous.encrypt("smtp")}, sms_api_key_enc = ${previous.encrypt("sms")}`;
    await sql`insert into users (email, display_name, role, totp_secret_enc) values ('a@firma.test', 'A', 'admin', ${previous.encrypt("totp")})`;

    expect(await rotate()).toBe(4);
    expect(vault.decrypt(await stored("alt"))).toBe("zugang-alt");
    expect(await stored("neu")).toBe(current);
    const [settings] = await sql<{ smtp: string; sms: string }[]>`
      select smtp_password_enc as smtp, sms_api_key_enc as sms from notification_settings`;
    expect([vault.decrypt(settings!.smtp), vault.decrypt(settings!.sms)]).toEqual(["smtp", "sms"]);
    const [user] = await sql<{ totp: string }[]>`select totp_secret_enc as totp from users`;
    expect(vault.decrypt(user!.totp)).toBe("totp");

    const [entry] = await listAudit(sql, { limit: 1 });
    expect(entry).toMatchObject({ action: "system.master_key_changed", details: { entries: 4 } });
    // Bleibt auch nach Ablauf der Löschfrist des Protokolls bekannt.
    expect(await sql`select 1 from instance where master_key_changed_at > now() - interval '1 minute'`).toHaveLength(1);
    expect((await verifyAuditChain(sql)).ok).toBe(true);
    // Bleibt die Variable stehen, passiert beim nächsten Start nichts mehr.
    expect(await rotate()).toBe(0);
    expect(await listAudit(sql, { limit: 10 })).toHaveLength(1);
  });

  it("verschlüsselt nur einmal, wenn web und worker gleichzeitig starten", async () => {
    await source("alt", previous.encrypt("zugang"));
    expect((await Promise.all([rotate(), rotate()])).sort()).toEqual([0, 1]);
    expect(vault.decrypt(await stored("alt"))).toBe("zugang");
  });

  it("ändert nichts, wenn ein Eintrag zu keinem der beiden Schlüssel passt", async () => {
    const old = previous.encrypt("zugang");
    await source("alt", old);
    await sql`update notification_settings set smtp_password_enc = ${previous.encrypt("smtp")}`;
    await sql`insert into users (email, display_name, role, totp_secret_enc)
      values ('a@firma.test', 'A', 'admin', ${createVault("ein-ganz-anderer-hauptschluessel-mit-genug-zeichen").encrypt("totp")})`;
    await expect(rotate()).rejects.toThrow(/users\.totp_secret_enc passt weder/);
    expect(await stored("alt")).toBe(old);
    expect(await listAudit(sql, { limit: 10 })).toHaveLength(0);
  });
});
