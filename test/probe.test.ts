import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/passwords.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { isBlockedAddress } from "../src/safety/addresses.js";
import { authSchemes, parseTarget, probe, type ProbeOptions } from "../src/sources/probe.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, testDb, testDeps } from "./helpers.js";

/** „Anbindung prüfen“ (KONZEPT.md, Abschnitt 5): Server ohne Anmeldung ansehen, Bericht ohne Namen und Inhalte. */

const HOST = "mail.geheim-firma.example";
const closers: (() => void)[] = [];
const requests: { url: string; headers: http.IncomingHttpHeaders }[] = [];

function listen(server: net.Server): Promise<number> {
  closers.push(() => server.close());
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function selfSigned(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(path.join(tmpdir(), "data-town-probe-"));
  const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", `/CN=${HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const exchange: http.RequestListener = (request, response) => {
  requests.push({ url: request.url ?? "", headers: request.headers });
  response.setHeader("server", "Microsoft-IIS/10.0");
  if (request.url === "/EWS/Exchange.asmx") {
    response.setHeader("www-authenticate", ["Negotiate", "NTLM", `Basic realm="${HOST}"`]);
    response.writeHead(401).end("geheimer Inhalt");
  } else if (request.url === "/owa/auth/logon.aspx") {
    response.setHeader("x-owa-version", "15.2.1544.11");
    response.end("geheimer Inhalt");
  } else if (request.url === "/") {
    response.writeHead(302, { location: `https://${HOST}/owa/?token=geheim` }).end();
  } else response.writeHead(404).end("geheimer Inhalt");
};

let closed = 0;
let exchangePort = 0;

beforeAll(async () => {
  exchangePort = await listen(https.createServer(selfSigned(), exchange));
  // Ein Port, auf dem sicher nichts läuft.
  const temp = net.createServer();
  closed = await new Promise((resolve) => temp.listen(0, "127.0.0.1", () => resolve((temp.address() as AddressInfo).port)));
  await new Promise((resolve) => temp.close(resolve));
});
afterAll(() => closers.forEach((close) => close()));

const options = (ports: Partial<NonNullable<ProbeOptions["ports"]>> = {}, extra: Partial<ProbeOptions> = {}): ProbeOptions => ({
  managed: false,
  version: "1.2.3",
  lookup: async () => [{ address: "127.0.0.1", family: 4 }],
  isBlocked: () => false,
  ports: { https: closed, http: closed, imaps: closed, imap: closed, ...ports },
  timeoutMs: 1500,
  ...extra,
});
const target = { host: HOST, scheme: "https" as const, port: null };

describe("Eingabe und gesperrte Adressen", () => {
  it("nimmt Name, Port und Adresse an, ohne Pfad", () => {
    expect(parseTarget(" mail.firma.de ")).toEqual({ host: "mail.firma.de", scheme: "https", port: null });
    expect(parseTarget("http://intern:8080/pfad?x=1")).toEqual({ host: "intern", scheme: "http", port: 8080 });
    expect(parseTarget("[2001:db8::1]:8443")).toEqual({ host: "2001:db8::1", scheme: "https", port: 8443 });
    // Schreibweisen für 127.0.0.1 werden vereinheitlicht und danach gesperrt.
    expect(parseTarget("0x7f.1")).toMatchObject({ host: "127.0.0.1" });
    for (const bad of ["", "https://", "ftp://firma.de", "https://anna:pw@firma.de", "firma.de:5432", "firma.de:22"]) expect(parseTarget(bad), bad).toBeTypeOf("string");
  });

  it("sperrt Instanz und Metadaten immer, interne Netze nur bei betreuten Instanzen", () => {
    for (const bad of ["127.0.0.1", "::1", "::", "0.0.0.0", "169.254.169.254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "fd00:ec2::254", "fe80::1", "100.100.100.200", "168.63.129.16", "64:ff9b::7f00:1", "kein-ip"]) {
      expect(isBlockedAddress(bad, false), bad).toBe(true);
      expect(isBlockedAddress(bad, true), bad).toBe(true);
    }
    for (const internal of ["10.255.254.7", "172.31.254.7", "fd12:3456::7"]) {
      expect(isBlockedAddress(internal, false), internal).toBe(false);
      expect(isBlockedAddress(internal, true), internal).toBe(true);
    }
    expect(isBlockedAddress("93.184.215.14", true)).toBe(false);
  });

  it("liest Anmeldearten ohne Parameter", () => {
    expect(authSchemes(["Negotiate", "NTLM", 'Basic realm="a, b", charset="UTF-8"'])).toEqual(["Negotiate", "NTLM", "Basic"]);
    expect(authSchemes(['Digest realm="x", nonce="y", Basic realm="z"'])).toEqual(["Digest", "Basic"]);
  });
});

describe("Prüfung", () => {
  it("erkennt Exchange und verrät im Bericht weder Server noch Inhalte", async () => {
    const result = await probe(target, "Mails aus Exchange", options({ https: exchangePort }));
    expect(result.outcome).toBe("reachable");
    expect(result.found).toEqual(["Exchange (EWS)", "Outlook im Web"]);
    expect(result.checks.find((check) => check.id === "ews")?.message).toContain("Negotiate, NTLM, Basic");
    expect(result.checks.find((check) => check.id === "owa")?.message).toContain("15.2.1544.11");
    expect(result.checks.find((check) => check.id === "certificate")).toMatchObject({ status: "yellow", message: expect.stringContaining("selbst signiert") });
    expect(result.report).toContain("Weiterleitung → ‹Server›/owa/");
    expect(result.report).toContain("Mails aus Exchange");
    expect(result.report).toContain("Data Town 1.2.3");
    for (const secret of ["geheim", "127.0.0.1", "token"]) expect(result.report).not.toContain(secret);
    // Weiterleitungen werden nicht verfolgt, Zugangsdaten nie gesendet.
    expect(requests.some((entry) => entry.url.startsWith("/owa/?"))).toBe(false);
    expect(requests.every((entry) => !entry.headers.authorization && !entry.headers.cookie)).toBe(true);
  });

  it("erkennt nichts, wenn der Server auf alles gleich antwortet", async () => {
    const same = await listen(http.createServer((_request, response) => response.writeHead(401, { "www-authenticate": "Basic realm=x" }).end()));
    const result = await probe(target, "x", options({ http: same }));
    expect(result.outcome).toBe("reachable");
    expect(result.found).toEqual([]);
    expect(result.checks.find((check) => check.id === "reach")).toMatchObject({ status: "yellow", message: expect.stringContaining("nur unverschlüsselt") });
    expect(result.checks.find((check) => check.id === "auth")?.message).toBe("Basic.");
  });

  it("erkennt WordPress, Nextcloud und IMAP", async () => {
    const web = await listen(
      http.createServer((request, response) => {
        if (request.url === "/status.php") response.end('{"installed":true,"productname":"Wolke"}');
        else if (request.url === "/wp-json/") response.writeHead(200, { link: '<https://x/wp-json/>; rel="https://api.w.org/"' }).end("{}");
        else if (request.url === "/.well-known/caldav") response.writeHead(301, { location: "/remote.php/dav/" }).end();
        else response.writeHead(404).end();
      }),
    );
    const imap = await listen(net.createServer((socket) => void socket.on("error", () => undefined).write("* OK bereit\r\n")));
    const result = await probe(target, "x", options({ http: web, imap }));
    expect(result.found).toEqual(["Kalender (CalDAV)", "Nextcloud", "WordPress", "IMAP"]);
  });

  it("unterscheidet abgelehnt, keine Antwort und unbekannten Namen", async () => {
    const refused = await probe(target, "x", options());
    expect(refused.outcome).toBe("unreachable");
    expect(refused.checks[0]?.message).toContain("lehnt die Verbindung ab");

    const silent = await listen(net.createServer((socket) => void socket.on("error", () => undefined)));
    const stuck = await probe(target, "x", options({ https: silent }, { timeoutMs: 300 }));
    expect(stuck.checks[0]?.message).toContain("verschlüsselte Verbindung scheitert");

    const unknown = await probe(target, "x", options({}, { lookup: async () => Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST}`), { code: "ENOTFOUND" })) }));
    expect(unknown.outcome).toBe("unresolved");
    expect(unknown.report).toContain("DNS: ENOTFOUND");
    expect(unknown.report).not.toContain(HOST);
  });

  it("verbindet nicht, sobald eine der Adressen gesperrt ist", async () => {
    const before = requests.length;
    const result = await probe(target, "x", {
      ...options({ https: exchangePort }),
      isBlocked: undefined,
      lookup: async () => [{ address: "93.184.215.14", family: 4 }, { address: "127.0.0.1", family: 4 }],
    });
    expect(result.outcome).toBe("blocked");
    expect(requests.length).toBe(before);
  });
});

describe("Route", () => {
  const sql = testDb();
  let app: ReturnType<typeof buildServer>;
  const cookies: Record<string, string> = {};
  const call = (who: string | null, body: unknown) =>
    app.inject({ method: "POST", url: "/api/admin/sources/probe", headers: { origin: "http://localhost", host: "localhost", ...(who ? { cookie: cookies[who]! } : {}) }, payload: body as object });

  beforeAll(async () => {
    await resetDatabase(sql);
    await migrate(sql);
    await sql`update setup_state set completed_at = now()`;
    for (const role of ["admin", "pruefer", "mitarbeiter"]) {
      const [row] = await sql<{ id: string }[]>`
        insert into users (email, display_name, role, password_hash)
        values (${`${role}@firma.test`}, ${role}, ${role}, ${await hashPassword("ein sicheres Passwort 123")}) returning id`;
      cookies[role] = `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}`;
    }
    app = buildServer({ ...testDeps(sql, { PUBLIC_URL: "http://localhost" }), probe: options({ https: exchangePort }) }, { uiDir: "/nicht/vorhanden" });
  });
  afterAll(async () => {
    await app.close();
    await sql.end();
  });

  const input = { address: HOST, purpose: "Mails von Frau Muster" };

  it("ist nur für Admins und protokolliert ohne Adresse und Text", async () => {
    expect((await call(null, input)).statusCode).toBe(401);
    expect((await call("pruefer", input)).statusCode).toBe(403);
    expect((await call("mitarbeiter", input)).statusCode).toBe(403);
    const ok = await call("admin", input);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().report).toContain("Exchange (EWS)");
    const rows = await sql<{ details: unknown; actor_label: string }[]>`select details, actor_label from audit_log where action = 'source.probed'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toEqual({ outcome: "reachable", found: ["Exchange (EWS)", "Outlook im Web"] });
  });

  it("begrenzt die Anzahl, ungültige Eingaben zählen nicht", async () => {
    expect((await call("admin", { address: "firma.de:22", purpose: "x" })).statusCode).toBe(400);
    for (let index = 0; index < 9; index++) expect((await call("admin", input)).statusCode).toBe(200);
    expect((await call("admin", input)).statusCode).toBe(429);
  });
});

it("verrät bei betreuten Instanzen nicht, ob es einen internen Namen gibt", async () => {
  const target = { host: "intern.firma.test", scheme: "https", port: null } as const;
  const run = (lookup: ProbeOptions["lookup"]) => probe(target, "Test", { managed: true, version: "1", lookup });
  const unknown = await run(async () => Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })));
  const internal = await run(async () => [{ address: "10.0.0.5", family: 4 }]);
  expect(internal).toEqual(unknown);
  expect(internal.outcome).toBe("blocked");
});
