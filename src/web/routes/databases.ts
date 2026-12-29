import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { withDatabase } from "../../connectors/database/index.js";
import { IDENTITY_QUERY } from "../../connectors/database/postgresql.js";
import { SUPABASE_ROLE } from "../../connectors/database/supabase.js";
import { DATABASE_ENGINES, ENGINE_LABELS, type DatabaseConfig } from "../../connectors/database/types.js";
import { nameSegment } from "../../connectors/http.js";
import { createSource, errorMessage, getSource, syncSource, type SourceDeps } from "../../sources/sources.js";
import { firstIssue, requireRole, type AppDeps } from "../context.js";
import { hostSchema, nameSchema } from "./mail.js";

/**
 * Datenbank anbinden (KONZEPT.md, Abschnitt 8, „Datenbank“). Ohne Verschlüsselung und ohne Passwort zugleich geht es
 * nicht, eins von beiden muss sein. Gespeichert wird erst, wenn die Anmeldung geklappt hat.
 */

const databaseSchema = z
  .object({
    engine: z.enum(DATABASE_ENGINES, "Unbekannte Datenbank."),
    name: nameSchema,
    host: hostSchema,
    port: z.number().int().min(1, "Der Port ist ungültig.").max(65535, "Der Port ist ungültig.").nullable().default(null),
    database: z.string().trim().min(1, "Bitte den Namen der Datenbank angeben.").max(200, "Der Name der Datenbank ist zu lang."),
    user: z.string().trim().max(320, "Der Benutzer ist zu lang.").default(""),
    password: z.string().max(500, "Das Passwort ist zu lang.").default(""),
    tls: z.boolean().default(true),
    allowSelfSigned: z.boolean().default(false),
    srv: z.boolean().default(false),
    authDatabase: z.string().trim().max(200).default(""),
  })
  .refine((value) => value.tls || value.password, "Ohne Verschlüsselung und ohne Passwort lässt sich keine Datenbank anbinden. Bitte mindestens eins davon.")
  .refine((value) => value.user || (value.engine === "mongodb" && !value.password), "Bitte den Benutzer angeben.")
  .refine((value) => value.port !== null || (value.engine === "mongodb" && value.srv), "Bitte den Port angeben.");

/** Bei Supabase steht fast alles fest. Verschlüsselung und Zertifikatsprüfung lassen sich nicht abschalten. */
const supabaseSchema = z.object({
  engine: z.literal("supabase"),
  name: nameSchema,
  project: z.string().trim().toLowerCase().regex(/^[a-z0-9]{10,40}$/, "Bitte die Projekt-Kennung angeben, z.B. abcdefghijklmnopqrst."),
  host: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+\.pooler\.supabase\.com$/, "Bitte die Adresse des Session-Poolers angeben, z.B. aws-0-eu-central-1.pooler.supabase.com."),
  password: z.string().min(1, "Bitte das Passwort angeben.").max(500, "Das Passwort ist zu lang."),
});

/** Eingaben aus dem Formular in einheitlicher Form. */
function readInput(body: unknown) {
  if ((body as { engine?: unknown } | null)?.engine !== "supabase") return databaseSchema.safeParse(body);
  return supabaseSchema
    .transform(({ project, ...input }) => ({
      ...input,
      port: 5432,
      database: "postgres",
      user: `${SUPABASE_ROLE}.${project}`,
      tls: true,
      allowSelfSigned: false,
      srv: false,
      authDatabase: "",
    }))
    .safeParse(body);
}

export function registerDatabaseRoutes(app: FastifyInstance, deps: AppDeps): void {
  const sourceDeps: SourceDeps = { sql: deps.sql, vault: deps.vault, logger: deps.logger, fetch: deps.fetch };

  app.post<{ Body: unknown }>("/api/admin/sources/database", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = readInput(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const input = parsed.data;
    const mongo = input.engine === "mongodb";
    const config: DatabaseConfig = {
      engine: input.engine,
      host: input.host,
      port: mongo && input.srv ? null : input.port,
      database: input.database,
      user: input.user,
      tls: input.tls,
      allowSelfSigned: input.tls && input.allowSelfSigned,
      // Bei Supabase heißt jede Datenbank „postgres“, da sagt der Name der Quelle mehr.
      root: await freeRoot(input.engine === "supabase" ? input.name : input.database, input.name),
      ...(mongo ? { srv: input.srv, authDatabase: input.authDatabase || "admin" } : {}),
    };
    const credentials = { password: input.password };
    try {
      const identity = await withDatabase(config, credentials, async (database) => {
        await database.tables(1);
        return database.identity?.();
      });
      if (identity) {
        const [own] = await deps.sql.unsafe(IDENTITY_QUERY);
        if (own?.identity === identity) return reply.code(400).send({ error: "own_database", message: "Das ist die eigene Datenbank von Data Town. Sie lässt sich nicht anbinden." });
      }
    } catch (error) {
      return reply.code(400).send({ error: "access", message: errorMessage(error) });
    }

    const id = randomUUID();
    await deps.sql.begin(async (tx) => {
      await createSource(tx, deps.vault, { id, kind: "database", name: input.name, config: config as unknown as Record<string, unknown>, credentials, accessLevel: "read" });
      await appendAuditTx(tx, {
        category: "admin",
        action: "source.created",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "source",
        targetId: id,
        details: {
          source: input.name,
          kind: "database",
          engine: ENGINE_LABELS[input.engine],
          host: input.host,
          port: config.port,
          database: input.database,
          user: input.user,
          tls: input.tls,
          password: input.password !== "",
          access: "read",
        },
      });
    });
    const result = await syncSource(sourceDeps, id, { userId: session.user.id, label: userLabel(session.user) });
    return reply.send({ source: await getSource(deps.sql, id), result });
  });

  /** Heißt schon eine angebundene Datenbank so, kommt der Name der Quelle dazu: Werkzeuge finden Tabellen über ihren Namen. */
  async function freeRoot(database: string, source: string): Promise<string> {
    const rows = await deps.sql<{ root: string }[]>`select lower(config->>'root') as root from sources where kind = 'database'`;
    const taken = new Set(rows.map((row) => row.root));
    const base = nameSegment(database);
    let root = taken.has(base.toLowerCase()) ? `${base} (${nameSegment(source)})` : base;
    for (let count = 2; taken.has(root.toLowerCase()); count += 1) root = `${base} (${nameSegment(source)} ${count})`;
    return root;
  }
}
