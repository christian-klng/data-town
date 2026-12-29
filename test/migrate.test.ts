import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { getSchemaVersion, loadMigrations, migrate } from "../src/db/migrate.js";
import { TEST_DATABASE_URL, migrationsDir, resetDatabase, testDb } from "./helpers.js";

const REAL_MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");

/** Die echten Migrationen bis einschließlich `version` in einem eigenen Verzeichnis. */
async function realMigrationsUpTo(version: number): Promise<string> {
  const names = (await readdir(REAL_MIGRATIONS)).filter((name) => /^\d{4}_.*\.sql$/.test(name) && Number(name.slice(0, 4)) <= version);
  return migrationsDir(Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(path.join(REAL_MIGRATIONS, name), "utf8")]))));
}

const sql = testDb();

beforeEach(async () => {
  await resetDatabase(sql);
});

afterAll(async () => {
  await sql.end();
});

describe("migrate", () => {
  it("0012 stellt Aktionen auf „pro Quelle“ um und macht die KI-Ablage zu einem normalen Ordner", async () => {
    await migrate(sql, { dir: await realMigrationsUpTo(11) });
    const [user] = await sql<{ id: string }[]>`insert into users (email, display_name, role) values ('a@firma.test', 'A', 'admin') returning id`;
    const [hub1] = await sql<{ id: string }[]>`insert into sources (kind, name) values ('github', 'Hub 1') returning id`;
    const [hub2] = await sql<{ id: string }[]>`insert into sources (kind, name) values ('github', 'Hub 2') returning id`;
    const [cloud] = await sql<{ id: string }[]>`insert into sources (kind, name) values ('nextcloud', 'Cloud') returning id`;
    await sql`insert into source_objects (source_id, external_id, kind, name, metadata)
      values (${cloud!.id}, 'ablage', 'ablage', 'KI-Ablage', ${sql.json({ path: "KI-Ablage", fileId: "77", writeTarget: true })})`;
    await sql`insert into mcps (user_id, name, template, custom_actions, pending_change)
      values (${user!.id}, 'M', 'custom', ${["github:repos.list", "nextcloud:ablage.write"]}, ${sql.json({ customActions: ["nextcloud:files.read"] })})`;

    await migrate(sql);
    const [mcp] = await sql<{ custom_actions: string[]; pending_change: { customActions: string[] }; object_levels: unknown }[]>`
      select custom_actions, pending_change, object_levels from mcps`;
    expect([...mcp!.custom_actions].sort()).toEqual([`${hub1!.id}:repos.list`, `${hub2!.id}:repos.list`, `${cloud!.id}:files.create`].sort());
    expect(mcp!.pending_change.customActions).toEqual([`${cloud!.id}:files.read`]);
    expect(mcp!.object_levels).toEqual({});
    const [ablage] = await sql<{ kind: string; external_id: string; metadata: Record<string, unknown> }[]>`select kind, external_id, metadata from source_objects`;
    expect(ablage).toMatchObject({ kind: "folder", external_id: "fileid:77" });
    expect(ablage!.metadata.writeTarget).toBeUndefined();
  });

  it("0016 setzt nur automatisch eingestufte Postfächer auf ⬜ zurück und lässt Rechte stehen", async () => {
    await migrate(sql, { dir: await realMigrationsUpTo(15) });
    const [user] = await sql<{ id: string }[]>`insert into users (email, display_name, role) values ('a@firma.test', 'A', 'admin') returning id`;
    const [mail] = await sql<{ id: string }[]>`insert into sources (kind, name) values ('imap', 'Mail') returning id`;
    const add = async (name: string, fields: { classification: string; parent?: string; inherited?: boolean; owner?: boolean; classified?: boolean }) => {
      const [row] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name, classification, classification_inherited, parent_id, owner_user_id, classified_at)
        values (${mail!.id}, ${name}, 'folder', ${name}, ${fields.classification}, ${fields.inherited ?? false}, ${fields.parent ?? null},
          ${fields.owner === false ? null : user!.id}, ${fields.classified ? new Date() : null}) returning id`;
      return row!.id;
    };
    const auto = await add("auto", { classification: "personal" });
    const inbox = await add("auto/INBOX", { classification: "personal", parent: auto, inherited: true });
    await add("auto/INBOX/Kunden", { classification: "personal", parent: inbox, inherited: true });
    await add("auto/Privat", { classification: "blocked", parent: auto, classified: true });
    const chosen = await add("bewusst", { classification: "personal", classified: true });
    await add("bewusst/INBOX", { classification: "personal", parent: chosen, inherited: true });
    await add("info", { classification: "personal", owner: false });
    await sql`insert into user_object_grants (user_id, object_id, can_read) values (${user!.id}, ${auto}, true)`;

    await migrate(sql);
    const rows = await sql<{ name: string; classification: string }[]>`select name, classification from source_objects`;
    expect(Object.fromEntries(rows.map((row) => [row.name, row.classification]))).toEqual({
      auto: "unclassified",
      "auto/INBOX": "unclassified",
      "auto/INBOX/Kunden": "unclassified",
      "auto/Privat": "blocked",
      bewusst: "personal",
      "bewusst/INBOX": "personal",
      info: "personal",
    });
    expect(await sql`select 1 from user_object_grants where object_id = ${auto} and can_read`).toHaveLength(1);
  });

  it("0019 gibt niemandem mehr Zugriff als vorher", async () => {
    await migrate(sql, { dir: await realMigrationsUpTo(18) });
    const [user] = await sql<{ id: string }[]>`insert into users (email, role) values ('a@firma.test', 'admin') returning id`;
    const add = async (name: string, read: boolean | null) => {
      const [source] = await sql<{ id: string }[]>`insert into sources (kind, name) values ('github', ${name}) returning id`;
      const [object] = await sql<{ id: string }[]>`
        insert into source_objects (source_id, external_id, kind, name) values (${source!.id}, 'r', 'repo', 'r') returning id`;
      if (read !== null) await sql`insert into user_object_grants (user_id, object_id, can_read) values (${user!.id}, ${object!.id}, ${read})`;
    };
    await add("mit Recht", true);
    await add("ohne Recht", null);
    await add("nur Ausnahme", false);
    await migrate(sql);
    const rows = await sql<{ name: string; mode: string }[]>`select s.name, a.mode from user_source_access a join sources s on s.id = a.source_id`;
    expect(Object.fromEntries(rows.map((row) => [row.name, row.mode]))).toEqual({ "mit Recht": "custom", "ohne Recht": "none", "nur Ausnahme": "none" });
  });

  it("spielt die echten Migrationen ein und ist beim zweiten Lauf idempotent", async () => {
    const first = await migrate(sql);
    expect(first.applied.length).toBeGreaterThan(0);
    expect(await getSchemaVersion(sql)).toBe(first.schemaVersion);

    const [instance] = await sql<{ count: number }[]>`select count(*)::int as count from instance`;
    expect(instance?.count).toBe(1);

    const second = await migrate(sql);
    expect(second.applied).toHaveLength(0);
  });

  it("spielt bei gleichzeitigem Start (web + worker) jede Migration nur einmal ein", async () => {
    const other = createDb(TEST_DATABASE_URL, { max: 2 });
    try {
      const [a, b] = await Promise.all([migrate(sql), migrate(other)]);
      // Die Nummern müssen nicht lückenlos sein (0009 ist z.B. für M6 reserviert).
      expect(a.applied.length + b.applied.length).toBe((await loadMigrations()).length);
    } finally {
      await other.end();
    }
  });

  it("holt übersprungene Versionen nach", async () => {
    const dir = await migrationsDir({ "0001_a.sql": "create table a (id int);" });
    await migrate(sql, { dir });
    await writeFile(path.join(dir, "0002_b.sql"), "create table b (id int);");
    await writeFile(path.join(dir, "0003_c.sql"), "create table c (id int);");

    const result = await migrate(sql, { dir });
    expect(result.applied.map((m) => m.version)).toEqual([2, 3]);
    expect(result.schemaVersion).toBe(3);
  });

  it("rollt eine fehlerhafte Migration vollständig zurück", async () => {
    const dir = await migrationsDir({
      "0001_ok.sql": "create table ok (id int);",
      "0002_kaputt.sql": "create table halb (id int); select * from gibt_es_nicht;",
    });
    await expect(migrate(sql, { dir })).rejects.toThrow(/0002_kaputt fehlgeschlagen/);

    expect(await getSchemaVersion(sql)).toBe(1);
    const [table] = await sql<{ exists: boolean }[]>`select to_regclass('halb') is not null as exists`;
    expect(table?.exists).toBe(false);
  });

  it("startet nicht, wenn die Datenbank neuer ist als die App", async () => {
    await migrate(sql);
    await sql`insert into schema_migrations (version, name, checksum) values (9999, 'zukunft', 'x')`;
    await expect(migrate(sql)).rejects.toThrow(/neuer als die App/);
  });

  it("erkennt nachträglich veränderte Migrationen", async () => {
    const dir = await migrationsDir({ "0001_a.sql": "create table a (id int);" });
    await migrate(sql, { dir });
    await writeFile(path.join(dir, "0001_a.sql"), "create table a (id bigint);");
    await expect(migrate(sql, { dir })).rejects.toThrow(/verändert/);
  });
});
