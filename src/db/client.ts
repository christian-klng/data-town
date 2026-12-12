import postgres from "postgres";

export type Sql = postgres.Sql;

export function createDb(databaseUrl: string, options: { max?: number } = {}): Sql {
  return postgres(databaseUrl, {
    max: options.max ?? 10,
    // Hinweise von Postgres (z.B. "relation already exists, skipping") nicht ins Log schreiben.
    onnotice: () => {},
  });
}
