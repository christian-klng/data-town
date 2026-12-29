import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit/audit.js";
import { createSession } from "../src/auth/sessions.js";
import { migrate } from "../src/db/migrate.js";
import { remindSecurity } from "../src/security/reminder.js";
import type { AccessReviewPerson, SecurityOverview } from "../src/shared/security.js";
import { buildServer } from "../src/web/server.js";
import { resetDatabase, testDb, testDeps } from "./helpers.js";

/** Sicherheits-Übersicht, zweiter Teil (KONZEPT.md, Abschnitt 17): Zuständige, Zugriffsprüfung, Erinnerung. */

const sql = testDb();
let app: ReturnType<typeof buildServer>;
let base = "";
let sourceId = "";
let objectId = "";
const people: Record<string, { id: string; cookie: string }> = {};

async function person(key: string, role: string): Promise<void> {
  const [row] = await sql<{ id: string }[]>`
    insert into users (email, display_name, role, password_hash) values (${`${key}@firma.test`}, ${key}, ${role}, 'x') returning id`;
  people[key] = { id: row!.id, cookie: `dt_session=${await createSession(sql, { userId: row!.id, mfa: true, hours: 1 })}` };
}

async function call<T = Record<string, unknown>>(who: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { origin: base, cookie: people[who]!.cookie, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: (await response.json()) as T };
}

const REVIEW = "/api/admin/security/access-review";
const reviewPeople = async () => (await call<{ people: AccessReviewPerson[] }>("anna", "GET", REVIEW)).json.people;
const seenOf = (list: AccessReviewPerson[]) => Object.fromEntries(list.map((entry) => [entry.userId, entry.hash]));
const checkText = async (id: string) =>
  (await call<SecurityOverview>("anna", "GET", "/api/security")).json.checks.find((check) => check.id === id)!.facts.map((fact) => fact.text).join(" | ");
const tasks = () => sql<{ id: string; status: string; title: string; details: { items: string[] } }[]>`
  select id, status, title, details from tasks where rule = 'security_expired' order by created_at`;

beforeAll(async () => {
  await resetDatabase(sql);
  await migrate(sql);
  await sql`update setup_state set completed_at = now()`;
  const deps = testDeps(sql);
  app = buildServer(deps, { uiDir: "/nicht/vorhanden" });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  deps.config.PUBLIC_URL = base;
  await person("anna", "admin");
  await person("paula", "pruefer");
  await person("mia", "mitarbeiter");
  const [source] = await sql<{ id: string }[]>`insert into sources (kind, name, health_status) values ('imap', 'Mail', 'green') returning id`;
  sourceId = source!.id;
  const [object] = await sql<{ id: string }[]>`
    insert into source_objects (source_id, external_id, kind, name, classification)
    values (${sourceId}, 'mbx:info', 'mailbox', 'info@firma.test', 'internal') returning id`;
  objectId = object!.id;
});

afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("Zuständige Person pro Quelle", () => {
  const set = (who: string, userId: string | null) => call(who, "PUT", `/api/admin/sources/${sourceId}/responsible`, { userId });

  it("setzen nur Admins, nur aktive Personen, mit Eintrag im Protokoll", async () => {
    expect(await checkText("inventory")).toContain("Ohne zuständige Person: Mail");
    expect((await set("paula", people.mia!.id)).status).toBe(403);
    expect((await set("anna", people.mia!.id)).status).toBe(200);
    expect((await listAudit(sql, { limit: 1 }))[0]).toMatchObject({ action: "source.responsible_changed", details: { source: "Mail", from: null, to: "mia" } });
    expect(await checkText("inventory")).toContain("Jede Quelle hat eine zuständige Person");
    const city = await call<{ sources: { responsible: unknown }[] }>("paula", "GET", "/api/city");
    expect(city.json.sources[0]!.responsible).toMatchObject({ label: "mia", active: true });
  });

  it("zählt deaktivierte Personen nicht und lässt sie nicht wählen", async () => {
    await sql`update users set active = false where id = ${people.mia!.id}`;
    expect(await checkText("inventory")).toContain("Ohne zuständige Person: Mail");
    expect((await set("anna", people.mia!.id)).status).toBe(400);
    await sql`update users set active = true where id = ${people.mia!.id}`;
    expect((await set("anna", null)).status).toBe(200);
  });
});

describe("Zugriffsprüfung", () => {
  it("sehen und speichern nur Admins, und nur vollständig", async () => {
    expect((await call("paula", "GET", REVIEW)).status).toBe(403);
    expect((await call("paula", "POST", REVIEW, { seen: {} })).status).toBe(403);
    const list = await reviewPeople();
    expect(list.map((entry) => [entry.name, entry.change])).toEqual([["anna", null], ["mia", null], ["paula", null]]);
    expect((await call("anna", "POST", REVIEW, { seen: seenOf(list.slice(1)) })).status).toBe(409);
    expect(await sql`select 1 from access_reviews`).toHaveLength(0);
    expect(await checkText("access-review")).toContain("Noch nie geprüft");
  });

  it("lehnt ab, wenn sich Rechte seit dem Ansehen geändert haben", async () => {
    const before = await reviewPeople();
    await sql`insert into user_source_access (user_id, source_id, mode) values (${people.mia!.id}, ${sourceId}, 'custom')
      on conflict (user_id, source_id) do update set mode = 'custom'`;
    await sql`insert into user_object_grants (user_id, object_id) values (${people.mia!.id}, ${objectId})`;
    expect((await call("anna", "POST", REVIEW, { seen: seenOf(before) })).status).toBe(409);

    const after = await reviewPeople();
    expect(after.find((entry) => entry.name === "mia")!.sources[0]).toMatchObject({ mode: "custom", total: 1, read: 1, write: 0 });
    expect((await call("anna", "POST", REVIEW, { seen: seenOf(after) })).json).toEqual({ people: 3 });
    expect((await listAudit(sql, { limit: 1 }))[0]).toMatchObject({ action: "security.access_reviewed", details: { people: 3 } });
    expect(await checkText("access-review")).toContain("von anna, wieder fällig am");
  });

  it("zeigt danach, bei wem sich etwas geändert hat", async () => {
    await sql`insert into mcps (user_id, name) values (${people.mia!.id}, 'Claude')`;
    await person("neu", "mitarbeiter");
    const list = await reviewPeople();
    expect(Object.fromEntries(list.map((entry) => [entry.name, entry.change]))).toEqual({ anna: "same", paula: "same", mia: "changed", neu: "new" });
  });
});

describe("Erinnerung an abgelaufene Punkte", () => {
  it("legt eine Aufgabe an, ergänzt sie und schließt sie von selbst", async () => {
    await remindSecurity(sql);
    // Nie beantwortete Fragen erinnern nicht.
    expect(await tasks()).toHaveLength(0);

    await call("anna", "POST", "/api/admin/security/answers", { question: "training", answer: "yes" });
    await sql`update security_answers set valid_until = now() - interval '1 day'`;
    await remindSecurity(sql);
    await remindSecurity(sql);
    const [task] = await tasks();
    expect(await tasks()).toHaveLength(1);
    expect(task).toMatchObject({ status: "open", details: { items: ["Frage 13"] } });

    await sql`update access_reviews set valid_until = now() - interval '1 day'`;
    await remindSecurity(sql);
    expect(await tasks()).toMatchObject([{ id: task!.id, details: { items: ["Frage 13", "Zugriffsprüfung"] } }]);

    // Von Hand lässt sie sich nicht erledigen.
    expect((await call("anna", "POST", `/api/admin/tasks/${task!.id}/done`, { note: "weg" })).status).toBe(409);
    const listed = await call<{ tasks: { ruleLabel: string }[] }>("paula", "GET", "/api/admin/tasks");
    expect(listed.json.tasks[0]!.ruleLabel).toBe("Sicherheits-Übersicht");

    await call("anna", "POST", "/api/admin/security/answers", { question: "training", answer: "yes" });
    expect(await tasks()).toMatchObject([{ status: "open", details: { items: ["Zugriffsprüfung"] } }]);
    expect((await call("anna", "POST", REVIEW, { seen: seenOf(await reviewPeople()) })).status).toBe(200);
    expect(await tasks()).toMatchObject([{ status: "done" }]);
  });

  it("legt bei gleichzeitigem Lauf nur eine Aufgabe an", async () => {
    await sql`update security_answers set valid_until = now() - interval '1 day'`;
    await Promise.all([remindSecurity(sql), remindSecurity(sql), remindSecurity(sql)]);
    expect((await tasks()).filter((task) => task.status === "open")).toHaveLength(1);
  });
});
