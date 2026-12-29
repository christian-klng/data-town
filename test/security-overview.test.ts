import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { describeAudit } from "../src/shared/audit-text.js";
import { SECURITY_QUESTIONS, type SecurityAnswer, type SecurityCheck, type SecurityOverview } from "../src/shared/security.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, testDb, testDeps } from "./helpers.js";

/** Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17) über echtes HTTP und echtes Postgres. */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let base = "";
let deps: ReturnType<typeof testDeps>;
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: string, options: { totp?: boolean } = {}): Promise<void> {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash, totp_secret_enc, last_login_at)
    values (${`${key}@firma.test`}, ${key}, ${role}, 'x', ${options.totp ? "x" : null}, now()) returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function call<T = Record<string, unknown>>(who: string | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, ...(who ? { cookie: people[who]!.cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: (await response.json()) as T };
}

const overview = async (who = "anna") => (await call<SecurityOverview>(who, "GET", "/api/security")).json;
async function checkOf(id: string): Promise<SecurityCheck> {
  return (await overview()).checks.find((check) => check.id === id)!;
}
const texts = (check: SecurityCheck) => check.facts.map((fact) => fact.text).join(" | ");
const answer = (who: string | null, body: Record<string, unknown>) =>
  call<{ answers: SecurityAnswer[]; error?: string }>(who, "POST", "/api/admin/security/answers", body);

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin", { totp: true });
  await person("paula", "pruefer");
  await person("mia", "mitarbeiter");
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Sicherheits-Übersicht: Zugang", () => {
  it("lesen dürfen Admins und Prüfer, sonst niemand", async () => {
    expect((await call("anna", "GET", "/api/security")).status).toBe(200);
    expect((await call("paula", "GET", "/api/security")).status).toBe(200);
    expect((await call("mia", "GET", "/api/security")).status).toBe(403);
    expect((await call(null, "GET", "/api/security")).status).toBe(401);
  });

  it("das Quiz beantworten nur Admins", async () => {
    const body = { question: "training", answer: "yes" };
    expect((await answer("paula", body)).status).toBe(403);
    expect((await answer("mia", body)).status).toBe(403);
    expect((await answer(null, body)).status).toBe(401);
    expect((await overview()).answers).toEqual([]);
  });
});

describe("Sicherheits-Übersicht: automatische Prüfungen", () => {
  it("nennt 17 Kriterien, 7 davon mit Fragen aus dem Quiz", async () => {
    const { checks } = await overview();
    expect(checks).toHaveLength(17);
    expect(checks.filter((check) => check.questions.length > 0)).toHaveLength(7);
    expect(new Set(checks.map((check) => check.id)).size).toBe(17);
  });

  it("bewertet Rollen und zweiten Faktor, offene Einladungen zählen nicht", async () => {
    await sql`insert into users (email, role) values ('eingeladen@firma.test', 'admin')`;
    expect((await checkOf("roles")).status).toBe("attention");
    expect(texts(await checkOf("roles"))).toContain("Nur 1 Admin");
    expect(texts(await checkOf("second-factor"))).toContain("0 von 2 übrigen Personen");
    await person("bernd", "admin", { totp: true });
    expect((await checkOf("roles")).status).toBe("ok");
    expect(texts(await checkOf("second-factor"))).toContain("Alle Admins nutzen ihn");
  });

  it("zeigt Probleme der Quellen bei Übertragung, Rechten, Überwachung und Inventar", async () => {
    const [source] = await sql<{ id: string }[]>`
      insert into sources (kind, name, health_status, health_checks) values ('database', 'ERP', 'red', ${sql.json([
        { id: "encryption", label: "Verschlüsselung", status: "yellow", message: "Unverschlüsselt: Klartext." },
        { id: "permissions", label: "Rechte", status: "red", message: "Mehr Rechte als vorgesehen: Der Datenbanknutzer darf schreiben." },
      ])}) returning id`;
    await sql`
      insert into sources (kind, name, health_status, health_checks) values ('miro', 'Boards', 'yellow', ${sql.json([
        { id: "permissions", label: "Rechte", status: "yellow", message: "Zum Schreiben fehlt boards:write." },
      ])})`;
    await sql`
      insert into source_objects (source_id, external_id, kind, name, classification)
      values (${source!.id}, 'a', 'table', 'kunden', 'personal'), (${source!.id}, 'b', 'table', 'artikel', 'unclassified')`;

    const transport = await checkOf("transport");
    expect(transport.status).toBe("attention");
    expect(texts(transport)).toContain("ERP: Unverschlüsselt");
    expect(texts(transport)).toContain("Verschlüsselt: Boards");

    const privileged = await checkOf("privileged");
    expect(privileged.status).toBe("problem");
    expect(texts(privileged)).toContain("ERP: Mehr Rechte als vorgesehen");
    // Fehlende Rechte sind kein Zuviel an Rechten.
    expect(texts(privileged)).not.toContain("Boards");

    expect(texts(await checkOf("monitoring"))).toContain("Quellen auf Rot: ERP");
    expect(texts(await checkOf("inventory"))).toContain("1 von 2 Objekten nicht eingestuft");
  });

  it("meldet Freigaben ohne zweite Person und selbst vergebene Rechte", async () => {
    expect((await checkOf("approvals")).status).toBe("ok");
    await sql`
      insert into mcps (user_id, name, approved_without_second_person) values (${people.anna!.id}, 'Claude', true)`;
    await sql`
      insert into user_source_access (user_id, source_id, mode, self_granted)
      select ${people.anna!.id}, id, 'global', true from sources where name = 'ERP'`;
    expect(texts(await checkOf("approvals"))).toContain("MCP „Claude“ (anna)");
    expect(texts(await checkOf("privileged"))).toContain("1 Recht selbst vergeben");
  });

  it("vergleicht die Version nur, wenn das möglich ist", async () => {
    expect((await checkOf("updates")).status).toBe("info");
    await sql`update update_check set checked_at = now(), latest_version = '2.0.0'`;
    deps.config.APP_VERSION = "1.9.0";
    expect(texts(await checkOf("updates"))).toContain("verfügbar ist 2.0.0");
    deps.config.APP_VERSION = "2.0.0";
    expect((await checkOf("updates")).status).toBe("ok");
    deps.config.UPDATE_CHECK = false;
    expect((await checkOf("updates")).status).toBe("attention");
    deps.config.UPDATE_CHECK = true;
  });
});

describe("Sicherheits-Übersicht: Quiz", () => {
  it("hat 15 fortlaufend nummerierte Fragen, nur die Zugriffsprüfung gilt 3 Monate", () => {
    expect(SECURITY_QUESTIONS.map((question) => question.number)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(SECURITY_QUESTIONS.filter((question) => question.validMonths !== 12).map((question) => [question.number, question.validMonths])).toEqual([[8, 3]]);
  });

  it("speichert Antwort, Person und Gültigkeit und protokolliert ohne die Notiz", async () => {
    const saved = await answer("anna", { question: "access-review", answer: "yes", note: "geprüft von Bernd" });
    expect(saved.status).toBe(200);
    expect(saved.json.answers).toHaveLength(1);
    const [entry] = saved.json.answers;
    expect(entry).toMatchObject({ question: "access-review", answer: "yes", note: "geprüft von Bernd", answeredBy: "anna", expired: false });
    const days = (Date.parse(entry!.validUntil) - Date.parse(entry!.answeredAt)) / 86_400_000;
    expect(days).toBeGreaterThan(88);
    expect(days).toBeLessThan(93);

    const [log] = await listAudit(sql, { limit: 1 });
    expect(log).toMatchObject({ action: "security.answered", targetId: "access-review", actorUserId: people.anna!.id });
    expect(describeAudit(log!)).toContain("Frage 8:");
    expect(JSON.stringify(log)).not.toContain("Bernd");
  });

  it("lehnt unbekannte Fragen, falsche Antworten und fehlende Pflicht-Notizen ab", async () => {
    expect((await answer("anna", { question: "gibt-es-nicht", answer: "yes" })).status).toBe(404);
    expect((await answer("anna", { question: "training", answer: "vielleicht" })).status).toBe(400);
    expect((await answer("anna", { question: "responsibility", answer: "yes", note: "  " })).json.error).toBe("note_required");
    expect((await answer("anna", { question: "responsibility", answer: "no" })).status).toBe(200);
  });

  it("zeigt die neueste Antwort, behält ältere und öffnet abgelaufene wieder", async () => {
    await answer("anna", { question: "training", answer: "no" });
    await answer("bernd", { question: "training", answer: "yes" });
    const latest = async () => (await overview("paula")).answers.find((entry) => entry.question === "training");
    expect(await latest()).toMatchObject({ answer: "yes", answeredBy: "bernd", expired: false });
    const [stored] = await sql<{ n: number }[]>`select count(*)::int as n from security_answers where question = 'training'`;
    expect(stored!.n).toBe(2);
    await sql`update security_answers set valid_until = now() - interval '1 day' where question = 'training'`;
    expect(await latest()).toMatchObject({ expired: true });
  });

  it("behält den Namen, wenn die Person gelöscht wird", async () => {
    await sql`delete from users where id = ${people.bernd!.id}`;
    expect((await overview()).answers.find((entry) => entry.question === "training")).toMatchObject({ answeredBy: "bernd" });
  });
});
