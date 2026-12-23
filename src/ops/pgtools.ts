import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * Aufruf der Postgres-Werkzeuge pg_dump und pg_restore (KONZEPT.md, Abschnitt 12).
 *
 * Die Verbindung geht über die Umgebungsvariablen PGHOST, PGPORT, PGUSER, PGPASSWORD und PGDATABASE, nicht über
 * Argumente: So taucht das Passwort nie in der Prozessliste auf. Daten fließen immer über stdin/stdout, damit die
 * Werkzeuge auch in einem anderen Container laufen können (lokal z.B. über `docker exec`).
 */
export interface PgTools {
  /** Schreibt eine vollständige Sicherung (Custom-Format) in die Datei. */
  dump(file: string): Promise<void>;
  /** Spielt eine Sicherung in die Datenbank ein, in einer einzigen Transaktion. */
  restore(file: string): Promise<void>;
  /** Liest aus einer Sicherung die höchste eingespielte Migration, ohne die Datenbank anzufassen. */
  schemaVersionOf(file: string): Promise<number>;
}

export function createPgTools(databaseUrl: string, options: { binDir?: string } = {}): PgTools {
  const env = connectionEnv(databaseUrl);
  const bin = (tool: string) => (options.binDir ? path.join(options.binDir, tool) : tool);

  return {
    async dump(file) {
      const child = run(bin("pg_dump"), ["--format=custom", "--no-password"], env);
      await settle(child.done, pipeline(child.process.stdout, createWriteStream(file, { mode: 0o600 })));
    },

    async restore(file) {
      const child = run(
        bin("pg_restore"),
        ["--dbname", env.PGDATABASE ?? "", "--single-transaction", "--exit-on-error", "--no-password"],
        env,
      );
      await settle(child.done, feed(file, child.process.stdin), drain(child.process.stdout));
    },

    async schemaVersionOf(file) {
      // Ohne --dbname gibt pg_restore das SQL-Skript aus. Nur die Daten der Tabelle schema_migrations.
      const child = run(bin("pg_restore"), ["--data-only", "--table=schema_migrations", "--file=-"], env);
      const chunks: Buffer[] = [];
      child.process.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      await settle(child.done, feed(file, child.process.stdin));
      return parseSchemaVersion(Buffer.concat(chunks).toString("utf8"));
    },
  };
}

/** Höchste Versionsnummer aus dem COPY-Block von schema_migrations, 0 wenn es keinen gibt. */
export function parseSchemaVersion(script: string): number {
  const lines = script.split("\n");
  const start = lines.findIndex((line) => /^COPY (public\.)?schema_migrations /.test(line));
  if (start < 0) return 0;
  let max = 0;
  for (const line of lines.slice(start + 1)) {
    if (line === "\\.") break;
    const version = Number(line.split("\t")[0]);
    if (Number.isInteger(version) && version > max) max = version;
  }
  return max;
}

function connectionEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const url = new URL(databaseUrl);
  return {
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, "")),
  };
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "ENOENT"
          ? new Error(`${path.basename(command)} nicht gefunden. Im Image ist der Postgres-Client enthalten, lokal PG_BIN_DIR setzen.`)
          : error,
      );
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} endete mit Code ${code}: ${stderr.trim().slice(0, 2000)}`));
    });
  });
  // Ein abgebrochener Prozess darf keinen unbehandelten Fehler am stdin auslösen.
  child.stdin.on("error", () => {});
  return { process: child, done };
}

/**
 * Wartet auf den Prozess und seine Datenströme. Bricht der Prozess ab, zählt seine Meldung (mit stderr), nicht ein
 * Folgefehler wie ein geschlossenes stdin.
 */
async function settle(done: Promise<void>, ...streams: Promise<unknown>[]): Promise<void> {
  const [processResult, ...streamResults] = await Promise.allSettled([done, ...streams]);
  if (processResult?.status === "rejected") throw processResult.reason;
  for (const result of streamResults) if (result.status === "rejected") throw result.reason;
}

/**
 * Übergibt die Datei an stdin. pg_restore darf fertig sein, bevor es alles gelesen hat (z.B. weil es nur eine Tabelle
 * braucht), dann schließt stdin vorzeitig. Das ist kein Fehler: Ob es geklappt hat, sagt der Exit-Code. Fehler beim
 * Lesen der Datei zählen weiter.
 */
async function feed(file: string, stdin: NodeJS.WritableStream): Promise<void> {
  try {
    await pipeline(createReadStream(file), stdin);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (!["ERR_STREAM_PREMATURE_CLOSE", "EPIPE", "ECONNRESET"].includes(code)) throw error;
  }
}

async function drain(stream: NodeJS.ReadableStream): Promise<void> {
  for await (const _chunk of stream) {
    // nichts: pg_restore schreibt beim Einspielen nichts Wichtiges nach stdout
  }
}
