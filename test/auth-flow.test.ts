import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { currentStep, totpCode } from "../src/auth/totp.js";
import { migrate } from "../src/db/migrate.js";
import { ensureSetupCode } from "../src/setup/setup.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

/**
 * Ende-zu-Ende über die HTTP-Schnittstellen mit eigenen Konten:
 * Einrichtung → erster Admin mit zweitem Faktor → Einladung → Login → Rollen → Sperre → Zurücksetzen → Protokoll.
 */

const ORIGIN = "http://data-town.test";
const sql = testDb();
const app = buildServer(testDeps(sql), { uiDir: "/nicht/vorhanden" });

type Jar = Record<string, string>;

function cookieHeader(jar: Jar): string {
  return Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function call(jar: Jar, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie: cookieHeader(jar), ...(method === "GET" ? {} : { origin: ORIGIN }) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  for (const cookie of response.cookies) {
    if (cookie.value === "" || cookie.maxAge === 0) delete jar[cookie.name];
    else jar[cookie.name] = cookie.value;
  }
  return response;
}

/** Token aus einem Einladungslink. */
function tokenOf(link: string): string {
  expect(link.startsWith(`${ORIGIN}/einladung/`)).toBe(true);
  return link.split("/einladung/")[1]!;
}

const ADMIN = { displayName: "Anna Admin", email: "anna@firma.test", password: "Annas sicheres Passwort 1" };
const BEN = { displayName: "Ben Mitarbeiter", email: "ben@firma.test", password: "Bens sicheres Passwort 2" };

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Eigene Konten", () => {
  const admin: Jar = {};
  const ben: Jar = {};
  let adminSecret = "";
  let adminStep = 0;
  let adminRecovery: string[] = [];
  let benId = "";
  let benInvite = "";

  it("lässt vor der Einrichtung keine Anmeldung zu", async () => {
    expect((await call({}, "GET", "/api/status")).json()).toMatchObject({ setupComplete: false });
    const login = await call({}, "POST", "/api/auth/login", { email: "x@y.de", password: "egal-egal-egal" });
    expect(login.statusCode).toBe(409);
    expect((await call({}, "POST", "/api/setup/admin", ADMIN)).statusCode).toBe(401);
  });

  it("verlangt den Einrichtungscode", async () => {
    const code = await ensureSetupCode(sql, silentLogger);
    expect((await call(admin, "POST", "/api/setup/code", { code: "AAAA-BBBB-CCCC" })).statusCode).toBe(400);
    expect((await call(admin, "POST", "/api/setup/code", { code: code!.toLowerCase() })).statusCode).toBe(200);
    expect((await call(admin, "GET", "/api/setup/state")).statusCode).toBe(200);
  });

  it("weist ändernde Anfragen von fremder Herkunft ab", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/setup/admin",
      headers: { cookie: cookieHeader(admin), origin: "https://boese.example" },
      payload: ADMIN,
    });
    expect(response.statusCode).toBe(403);
  });

  it("legt den ersten Admin an und schließt die Einrichtung erst mit dem zweiten Faktor ab", async () => {
    const short = await call(admin, "POST", "/api/setup/admin", { ...ADMIN, password: "zu kurz" });
    expect(short.statusCode).toBe(400);

    const created = await call(admin, "POST", "/api/setup/admin", ADMIN);
    expect(created.json()).toEqual({ next: "totp_setup" });
    expect(admin.dt_challenge).toBeDefined();
    expect(admin.dt_session).toBeUndefined();
    expect((await call(admin, "GET", "/api/status")).json().setupComplete).toBe(false);

    const start = await call(admin, "POST", "/api/auth/totp-setup/start");
    adminSecret = start.json().secret;
    expect(start.json().uri).toContain("otpauth://totp/data-town");
    expect(start.json().qr).toMatch(/^data:image\/png;base64,/);

    expect((await call(admin, "POST", "/api/auth/totp-setup/confirm", { code: "000000" })).statusCode).toBe(400);

    adminStep = currentStep();
    const confirmed = await call(admin, "POST", "/api/auth/totp-setup/confirm", { code: totpCode(adminSecret, adminStep) });
    expect(confirmed.statusCode).toBe(200);
    adminRecovery = confirmed.json().recoveryCodes;
    expect(adminRecovery).toHaveLength(10);
    expect(admin.dt_session).toBeDefined();

    expect((await call(admin, "GET", "/api/status")).json().setupComplete).toBe(true);
    expect((await call(admin, "GET", "/api/me")).json()).toMatchObject({
      user: { role: "admin", email: ADMIN.email, totpEnabled: true },
      mfa: true,
    });
    expect((await call(admin, "POST", "/api/setup/code", { code: "egal" })).statusCode).toBe(409);
  });

  it("legt Nutzer mit Einladungslink an", async () => {
    const created = await call(admin, "POST", "/api/admin/users", { displayName: BEN.displayName, email: BEN.email });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ user: { role: "mitarbeiter", hasPassword: false }, linkDays: 7 });
    benId = created.json().user.id;
    benInvite = tokenOf(created.json().link);

    const duplicate = await call(admin, "POST", "/api/admin/users", { displayName: "Doppelt", email: "BEN@firma.test" });
    expect(duplicate.statusCode).toBe(409);

    const list = (await call(admin, "GET", "/api/admin/users")).json().users as { id: string; linkExpiresAt: string | null }[];
    expect(list.find((u) => u.id === benId)?.linkExpiresAt).not.toBeNull();
  });

  it("lässt die Person über den Link ihr Passwort setzen, aber nur einmal", async () => {
    const info = await call({}, "GET", `/api/links/${benInvite}`);
    expect(info.json()).toMatchObject({ purpose: "invite", email: BEN.email });

    expect((await call({}, "POST", `/api/links/${benInvite}`, { password: "kurz" })).statusCode).toBe(400);
    expect((await call({}, "POST", `/api/links/${benInvite}`, { password: BEN.password })).statusCode).toBe(200);
    expect((await call({}, "POST", `/api/links/${benInvite}`, { password: BEN.password })).statusCode).toBe(404);
    expect((await call({}, "GET", `/api/links/${benInvite}`)).statusCode).toBe(404);
  });

  it("meldet Mitarbeiter mit Passwort an, ohne Adminrechte", async () => {
    const wrong = await call(ben, "POST", "/api/auth/login", { email: BEN.email, password: "falsches Passwort!" });
    expect(wrong.statusCode).toBe(401);
    const unknown = await call(ben, "POST", "/api/auth/login", { email: "niemand@firma.test", password: "falsches Passwort!" });
    expect(unknown.json().message).toBe(wrong.json().message);

    const login = await call(ben, "POST", "/api/auth/login", { email: " Ben@Firma.test ", password: BEN.password });
    expect(login.json()).toEqual({ next: "done" });
    expect((await call(ben, "GET", "/api/me")).json()).toMatchObject({ user: { role: "mitarbeiter" }, mfa: false });
    expect((await call(ben, "GET", "/api/admin/users")).statusCode).toBe(403);
    expect((await call(ben, "GET", "/api/audit")).statusCode).toBe(403);
  });

  it("beendet bei Rollenwechsel die Sitzung und schützt den eigenen Zugang", async () => {
    const adminId = (await call(admin, "GET", "/api/me")).json().user.id;
    expect((await call(admin, "PATCH", `/api/admin/users/${adminId}`, { active: false })).statusCode).toBe(400);
    expect((await call(admin, "POST", `/api/admin/users/${adminId}/link`)).statusCode).toBe(400);

    expect((await call(admin, "PATCH", `/api/admin/users/${benId}`, { role: "pruefer" })).statusCode).toBe(200);
    expect((await call(ben, "GET", "/api/me")).statusCode).toBe(401);
    expect((await call(ben, "POST", "/api/auth/login", { email: BEN.email, password: BEN.password })).json().next).toBe("done");
    expect((await call(ben, "GET", "/api/audit")).statusCode).toBe(200);
  });

  it("sperrt deaktivierte Nutzer aus", async () => {
    await call(admin, "PATCH", `/api/admin/users/${benId}`, { active: false });
    const login = await call({}, "POST", "/api/auth/login", { email: BEN.email, password: BEN.password });
    expect(login.json().error).toBe("inactive");
    await call(admin, "PATCH", `/api/admin/users/${benId}`, { active: true });
  });

  it("verlangt bei Admins den zweiten Faktor, jeden Code nur einmal, Wiederherstellungscodes gehen auch", async () => {
    await call(admin, "POST", "/api/auth/logout");
    expect((await call(admin, "GET", "/api/me")).statusCode).toBe(401);

    const login = await call(admin, "POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect(login.json()).toEqual({ next: "totp" });
    expect((await call(admin, "GET", "/api/me")).statusCode).toBe(401);
    // Schon benutzter Code (aus der Einrichtung) gilt nicht noch einmal.
    const replay = await call(admin, "POST", "/api/auth/second-factor", { code: totpCode(adminSecret, adminStep) });
    expect(replay.statusCode).toBe(401);
    const ok = await call(admin, "POST", "/api/auth/second-factor", { code: totpCode(adminSecret, adminStep + 1) });
    expect(ok.statusCode).toBe(200);
    expect((await call(admin, "GET", "/api/me")).json().mfa).toBe(true);

    const other: Jar = {};
    await call(other, "POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    const recovery = await call(other, "POST", "/api/auth/second-factor", { code: adminRecovery[0]!.toLowerCase() });
    expect(recovery.statusCode).toBe(200);
    const again: Jar = {};
    await call(again, "POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    expect((await call(again, "POST", "/api/auth/second-factor", { code: adminRecovery[0]! })).statusCode).toBe(401);
    expect((await call(admin, "GET", "/api/account")).json()).toMatchObject({ recoveryCodesLeft: 9, totpRequired: true });
    expect((await call(admin, "POST", "/api/account/totp/disable", { code: adminRecovery[1]! })).statusCode).toBe(403);
  });

  it("sperrt ein Konto nach 10 Fehlversuchen, auch für das richtige Passwort", async () => {
    for (let i = 0; i < 10; i++) {
      const response = await call({}, "POST", "/api/auth/login", { email: BEN.email, password: `falsch ${i} xxxxxx` });
      expect(response.statusCode).toBe(401);
    }
    const locked = await call({}, "POST", "/api/auth/login", { email: BEN.email, password: BEN.password });
    expect(locked.statusCode).toBe(429);
    const users = (await call(admin, "GET", "/api/admin/users")).json().users as { id: string; lockedUntil: string | null }[];
    expect(users.find((u) => u.id === benId)?.lockedUntil).not.toBeNull();
  });

  it("setzt Konten zurück: altes Passwort und Sitzungen ungültig, neues Passwort über den Link", async () => {
    const reset = await call(admin, "POST", `/api/admin/users/${benId}/link`);
    expect(reset.json()).toMatchObject({ reset: true });
    expect((await call(ben, "GET", "/api/me")).statusCode).toBe(401);
    const old = await call({}, "POST", "/api/auth/login", { email: BEN.email, password: BEN.password });
    expect(old.statusCode).toBe(401);

    const token = tokenOf(reset.json().link);
    expect((await call({}, "GET", `/api/links/${token}`)).json().purpose).toBe("reset");
    BEN.password = "Bens neues Passwort 3";
    expect((await call({}, "POST", `/api/links/${token}`, { password: BEN.password })).statusCode).toBe(200);
    expect((await call(ben, "POST", "/api/auth/login", { email: BEN.email, password: BEN.password })).json().next).toBe("done");
  });

  it("lässt Nutzer den zweiten Faktor freiwillig einrichten und das Passwort ändern", async () => {
    const start = await call(ben, "POST", "/api/auth/totp-setup/start");
    const secret = start.json().secret as string;
    const step = currentStep();
    const confirm = await call(ben, "POST", "/api/auth/totp-setup/confirm", { code: totpCode(secret, step) });
    expect(confirm.json().recoveryCodes).toHaveLength(10);
    expect((await call(ben, "GET", "/api/account")).json()).toMatchObject({ totpEnabled: true, totpRequired: false });

    const wrongCurrent = await call(ben, "POST", "/api/account/password", { current: "falsch", password: "noch ein neues Passwort" });
    expect(wrongCurrent.statusCode).toBe(400);
    const changed = await call(ben, "POST", "/api/account/password", { current: BEN.password, password: "noch ein neues Passwort" });
    expect(changed.statusCode).toBe(200);
    expect((await call(ben, "GET", "/api/me")).statusCode).toBe(200);

    expect((await call(ben, "POST", "/api/account/totp/disable", { code: totpCode(secret, step + 1) })).statusCode).toBe(200);
    expect((await call(ben, "GET", "/api/account")).json().totpEnabled).toBe(false);
  });

  it("protokolliert alles in einer unveränderten Kette, ohne Passwörter und Schlüssel", async () => {
    const audit = await call(admin, "GET", "/api/audit?limit=200");
    const actions = new Set((audit.json().entries as { action: string }[]).map((e) => e.action));
    for (const action of [
      "setup.code_failed",
      "setup.code_verified",
      "setup.admin_created",
      "setup.completed",
      "login.success",
      "login.failed",
      "logout",
      "user.created",
      "user.role_changed",
      "user.deactivated",
      "user.activated",
      "user.reset",
      "account.password_set",
      "account.password_changed",
      "account.totp_enabled",
      "account.totp_disabled",
    ]) {
      expect(actions, action).toContain(action);
    }
    for (const secret of [ADMIN.password, BEN.password, adminSecret, adminRecovery[0]!, benInvite]) {
      expect(audit.body).not.toContain(secret);
    }
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true });

    const [row] = await sql<{ password_hash: string; totp_secret_enc: string }[]>`
      select password_hash, totp_secret_enc from users where lower(email) = ${ADMIN.email}`;
    expect(row!.password_hash).toMatch(/^scrypt\$/);
    expect(row!.totp_secret_enc).toMatch(/^v1:/);
    expect(row!.totp_secret_enc).not.toContain(adminSecret);
  });
});
