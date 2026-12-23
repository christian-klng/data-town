import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgTools } from "../src/ops/pgtools.js";

/** Nachgestelltes pg_restore: braucht keine Datenbank und beendet sich, ohne stdin ganz zu lesen. */
describe("pg_restore ist fertig, bevor die ganze Datei übergeben ist", () => {
  let dir: string;
  let dump: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "data-town-pgtools-"));
    dump = path.join(dir, "test.dump");
    await writeFile(dump, Buffer.alloc(4 * 1024 * 1024)); // mehr, als in den Puffer der Pipe passt
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const toolsWith = async (script: string) => {
    const file = path.join(dir, "pg_restore");
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    return createPgTools("postgres://u:p@127.0.0.1:1/db", { binDir: dir });
  };

  it("liest die Schema-Version trotzdem", async () => {
    const tools = await toolsWith(`printf 'COPY public.schema_migrations (version) FROM stdin;\\n14\\n15\\n\\\\.\\n'`);
    expect(await tools.schemaVersionOf(dump)).toBe(15);
  });

  it("wertet ein erfolgreiches Einspielen nicht als Fehler", async () => {
    await expect((await toolsWith("exit 0")).restore(dump)).resolves.toBeUndefined();
  });

  it("meldet weiter, wenn pg_restore scheitert", async () => {
    const tools = await toolsWith("echo 'kaputtes Archiv' >&2; exit 1");
    await expect(tools.schemaVersionOf(dump)).rejects.toThrow(/pg_restore endete mit Code 1: kaputtes Archiv/);
    await expect(tools.restore(dump)).rejects.toThrow(/kaputtes Archiv/);
  });

  it("meldet weiter, wenn sich die Datei nicht lesen lässt", async () => {
    const tools = await toolsWith("cat > /dev/null");
    await expect(tools.schemaVersionOf(path.join(dir, "fehlt.dump"))).rejects.toThrow(/ENOENT/);
    await expect(tools.restore(path.join(dir, "fehlt.dump"))).rejects.toThrow(/ENOENT/);
  });
});
