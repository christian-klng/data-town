import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { getSchemaVersion, loadMigrations, migrate } from "../src/db/migrate.js";
import { TEST_DATABASE_URL, migrationsDir, resetDatabase, testDb } from "./helpers.js";

const sql = testDb();

beforeEach(async () => {
  await resetDatabase(sql);
});

afterAll(async () => {
  await sql.end();
});

describe("migrate", () => {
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
