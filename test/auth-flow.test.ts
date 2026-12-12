import { Events, OAuth2Server } from "oauth2-mock-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/audit/audit.js";
import { clearDiscoveryCache } from "../src/auth/oidc.js";
import { migrate } from "../src/db/migrate.js";
import { ensureSetupCode } from "../src/setup/setup.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, silentLogger, testDb, testDeps } from "./helpers.js";

/**
 * Ende-zu-Ende über die HTTP-Schnittstellen, mit einem Mock-IdP (oauth2-mock-server) statt Authentik/Entra:
 * Einrichtung → erster Admin → weitere Nutzer → Rollen → Protokoll.
 */

const ORIGIN = "http://data-town.test";
const sql = testDb();
const deps = testDeps(sql);
const app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
const idp = new OAuth2Server();

/** Claims, die der Mock-IdP in das nächste Token schreibt. */
let nextClaims: Record<string, unknown> = {};

type Jar = Record<string, string>;

function cookieHeader(jar: Jar): string {
  return Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function storeCookies(jar: Jar, response: { cookies: { name: string; value: string; maxAge?: number }[] }): void {
  for (const cookie of response.cookies) {
    if (cookie.value === "" || cookie.maxAge === 0) delete jar[cookie.name];
    else jar[cookie.name] = cookie.value;
  }
}

async function call(jar: Jar, method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) {
  const response = await app.inject({
    method,
    url,
    headers: { cookie: cookieHeader(jar), ...(method === "GET" ? {} : { origin: ORIGIN }) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  storeCookies(jar, response);
  return response;
}

/** Spielt den Browser: /auth/login → IdP → /auth/callback. Liefert das Ziel der letzten Weiterleitung. */
async function loginVia(jar: Jar, purpose: "login" | "setup", claims: Record<string, unknown>): Promise<string> {
  nextClaims = claims;
  const start = await call(jar, "GET", `/auth/login${purpose === "setup" ? "?purpose=setup" : ""}`);
  expect(start.statusCode).toBe(302);
  const authorizeUrl = start.headers.location as string;
  if (!authorizeUrl.startsWith(idp.issuer.url!)) return authorizeUrl;

  const atIdp = await fetch(authorizeUrl, { redirect: "manual" });
  const callback = new URL(atIdp.headers.get("location")!);
  expect(callback.origin + callback.pathname).toBe(`${ORIGIN}/auth/callback`);

  const done = await call(jar, "GET", callback.pathname + callback.search);
  expect(done.statusCode).toBe(302);
  return done.headers.location as string;
}

const ADMIN = { sub: "admin-1", email: "anna@firma.test", name: "Anna Admin", amr: ["pwd", "mfa"] };
const EMPLOYEE = { sub: "employee-1", email: "ben@firma.test", name: "Ben Mitarbeiter", amr: ["pwd"] };

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  clearDiscoveryCache();
  await idp.issuer.keys.generate("RS256");
  await idp.start(0, "localhost");
  idp.service.on(Events.BeforeTokenSigning, (token) => {
    Object.assign(token.payload, nextClaims);
  });
});

afterAll(async () => {
  await idp.stop();
  await app.close();
  await sql.end();
});

describe("Einrichtung und Anmeldung", () => {
  const admin: Jar = {};
  const employee: Jar = {};
  let employeeId = "";

  it("verlangt vor der Einrichtung den Code und lässt keine normalen Logins zu", async () => {
    const status = await call({}, "GET", "/api/status");
    expect(status.json()).toMatchObject({ setupComplete: false, idpName: null });

    const login = await call({}, "GET", "/auth/login");
    expect(login.headers.location).toBe("/setup");

    const state = await call({}, "GET", "/api/setup/state");
    expect(state.statusCode).toBe(401);
  });

  it("lehnt falsche Einrichtungscodes ab und akzeptiert den richtigen", async () => {
    const code = await ensureSetupCode(sql, silentLogger);
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const wrong = await call(admin, "POST", "/api/setup/code", { code: "AAAA-BBBB-CCCC" });
    expect(wrong.statusCode).toBe(400);

    const right = await call(admin, "POST", "/api/setup/code", { code: code!.toLowerCase().replace(/-/g, " ") });
    expect(right.statusCode).toBe(200);
    expect(admin.dt_setup).toBeDefined();
  });

  it("weist ändernde Anfragen von fremder Herkunft ab", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/setup/idp",
      headers: { cookie: cookieHeader(admin), origin: "https://boese.example" },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  });

  it("prüft den IdP vor dem Speichern und speichert das Secret verschlüsselt", async () => {
    const unreachable = await call(admin, "POST", "/api/setup/idp", {
      displayName: "Test-IdP",
      issuer: "http://localhost:1/nicht-da",
      clientId: "data-town",
      clientSecret: "secret-123",
    });
    expect(unreachable.statusCode).toBe(400);

    const saved = await call(admin, "POST", "/api/setup/idp", {
      displayName: "Test-IdP",
      issuer: idp.issuer.url,
      clientId: "data-town",
      clientSecret: "secret-123",
      requireAdminMfa: true,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().idp).toMatchObject({ hasClientSecret: true });
    expect(saved.body).not.toContain("secret-123");

    const [row] = await sql<{ client_secret_enc: string }[]>`select client_secret_enc from idp_config`;
    expect(row!.client_secret_enc).toMatch(/^v1:/);
    expect(row!.client_secret_enc).not.toContain("secret-123");

    const state = await call(admin, "GET", "/api/setup/state");
    expect(state.json()).toMatchObject({ redirectUri: `${ORIGIN}/auth/callback`, idp: { displayName: "Test-IdP" } });
  });

  it("lässt den ersten Admin ohne zweiten Faktor nicht herein", async () => {
    const target = await loginVia(admin, "setup", { ...ADMIN, amr: ["pwd"] });
    expect(target).toBe("/setup?error=mfa_required");
    expect((await call(admin, "GET", "/api/status")).json().setupComplete).toBe(false);
  });

  it("macht die erste Anmeldung mit zweitem Faktor zum Admin und schließt die Einrichtung ab", async () => {
    const target = await loginVia(admin, "setup", ADMIN);
    expect(target).toBe("/");
    expect(admin.dt_session).toBeDefined();

    const me = await call(admin, "GET", "/api/me");
    expect(me.json()).toMatchObject({ user: { role: "admin", email: ADMIN.email }, mfa: true });
    expect((await call(admin, "GET", "/api/status")).json()).toMatchObject({ setupComplete: true, idpName: "Test-IdP" });

    const again = await call(admin, "POST", "/api/setup/code", { code: "egal" });
    expect(again.statusCode).toBe(409);
  });

  it("legt neue Personen beim ersten Login als Mitarbeiter an, ohne Adminrechte", async () => {
    expect(await loginVia(employee, "login", EMPLOYEE)).toBe("/");
    const me = await call(employee, "GET", "/api/me");
    expect(me.json()).toMatchObject({ user: { role: "mitarbeiter" }, mfa: false });
    employeeId = me.json().user.id;

    expect((await call(employee, "GET", "/api/admin/users")).statusCode).toBe(403);
    expect((await call(employee, "GET", "/api/audit")).statusCode).toBe(403);
  });

  it("lässt Admins Rollen ändern, beendet dabei die Sitzung der Person und schützt den eigenen Zugang", async () => {
    const users = await call(admin, "GET", "/api/admin/users");
    expect(users.json().users).toHaveLength(2);
    const adminId = (await call(admin, "GET", "/api/me")).json().user.id;

    const self = await call(admin, "PATCH", `/api/admin/users/${adminId}`, { active: false });
    expect(self.statusCode).toBe(400);

    const promote = await call(admin, "PATCH", `/api/admin/users/${employeeId}`, { role: "pruefer" });
    expect(promote.statusCode).toBe(200);
    expect((await call(employee, "GET", "/api/me")).statusCode).toBe(401);

    expect(await loginVia(employee, "login", EMPLOYEE)).toBe("/");
    expect((await call(employee, "GET", "/api/audit")).statusCode).toBe(200);
    expect((await call(employee, "GET", "/api/admin/users")).statusCode).toBe(403);
  });

  it("sperrt deaktivierte Nutzer aus", async () => {
    await call(admin, "PATCH", `/api/admin/users/${employeeId}`, { active: false });
    expect(await loginVia(employee, "login", EMPLOYEE)).toBe("/login?error=inactive");
    await call(admin, "PATCH", `/api/admin/users/${employeeId}`, { active: true });
  });

  it("verlangt bei Admins den zweiten Faktor auch bei späteren Logins", async () => {
    const other: Jar = {};
    expect(await loginVia(other, "login", { ...ADMIN, amr: ["pwd"] })).toBe("/login?error=mfa_required");
  });

  it("ändert den IdP nur mit Prüfung und protokolliert ohne Secret", async () => {
    const response = await call(admin, "PUT", "/api/admin/idp", {
      displayName: "Firmen-Login",
      issuer: idp.issuer.url,
      clientId: "data-town",
      clientSecret: "",
      requireAdminMfa: true,
    });
    expect(response.statusCode).toBe(200);
    expect((await call(admin, "GET", "/api/status")).json().idpName).toBe("Firmen-Login");
  });

  it("protokolliert alles in einer unveränderten Kette, ohne Geheimnisse", async () => {
    const audit = await call(admin, "GET", "/api/audit?limit=200");
    const actions = (audit.json().entries as { action: string }[]).map((e) => e.action);
    for (const action of [
      "setup.code_failed",
      "setup.code_verified",
      "setup.idp_configured",
      "setup.completed",
      "login.success",
      "login.failed",
      "user.created",
      "user.role_changed",
      "user.deactivated",
      "user.activated",
      "idp.updated",
    ]) {
      expect(actions).toContain(action);
    }
    expect(audit.body).not.toContain("secret-123");
    expect(await verifyAuditChain(sql)).toMatchObject({ ok: true });

    const logout = await call(admin, "POST", "/auth/logout");
    expect(logout.statusCode).toBe(200);
    expect((await call(admin, "GET", "/api/me")).statusCode).toBe(401);
  });
});
