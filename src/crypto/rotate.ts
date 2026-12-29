import { appendAuditTx } from "../audit/audit.js";
import type { Sql } from "../db/client.js";
import type { Logger } from "../logger.js";
import type { Vault } from "./vault.js";

/** Fester Schlüssel für die Sperre: Starten web und worker gleichzeitig, verschlüsselt nur einer um. */
const ROTATE_LOCK_ID = 7_412_003;

/**
 * Wechsel des Hauptschlüssels (KONZEPT.md, Abschnitt 13): verschlüsselt beim Start alle Tresor-Einträge, die noch mit
 * dem alten Schlüssel gesichert sind, mit dem neuen. Alles in einer Transaktion: Passt ein Eintrag zu keinem der
 * beiden Schlüssel, bleibt die Datenbank, wie sie war, und der Start bricht ab.
 *
 * Betroffen ist jede Spalte, deren Name auf „_enc“ endet. Neue Tresor-Spalten müssen deshalb so heißen.
 */
export async function rotateMasterKey(options: { sql: Sql; logger: Logger; vault: Vault; previous: Vault }): Promise<number> {
  const { sql, logger, vault, previous } = options;
  const changed = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${ROTATE_LOCK_ID})`;
    const columns = await tx<{ table: string; column: string }[]>`
      select c.table_name as "table", c.column_name as "column"
      from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.column_name like '%\\_enc'
      order by 1, 2`;
    let count = 0;
    for (const { table, column } of columns) {
      const rows = await tx<{ value: string }[]>`
        select ${tx(column)} as value from ${tx(table)} where ${tx(column)} is not null for update`;
      for (const { value } of rows) {
        if (opens(vault, value)) continue;
        if (!opens(previous, value)) {
          throw new Error(
            `Wechsel des Hauptschlüssels abgebrochen, es wurde nichts geändert: Ein Eintrag in ${table}.${column} passt weder zu ` +
              "DATA_TOWN_MASTER_KEY noch zu DATA_TOWN_MASTER_KEY_OLD. Bitte beide Werte prüfen.",
          );
        }
        // Jeder Eintrag ist durch seinen Zufallswert (IV) eindeutig, der alte Wert trifft also genau diese Zeile.
        await tx`update ${tx(table)} set ${tx(column)} = ${vault.encrypt(previous.decrypt(value))} where ${tx(column)} = ${value}`;
        count++;
      }
    }
    if (count > 0) {
      await tx`update instance set master_key_changed_at = now()`;
      await appendAuditTx(tx, { category: "system", action: "system.master_key_changed", actorLabel: "System", details: { entries: count } });
    }
    return count;
  });
  if (changed > 0) logger.warn({ entries: changed }, "Hauptschlüssel gewechselt. DATA_TOWN_MASTER_KEY_OLD kann entfernt werden.");
  else logger.warn("Alle Einträge nutzen schon den aktuellen Hauptschlüssel. DATA_TOWN_MASTER_KEY_OLD kann entfernt werden.");
  return changed;
}

function opens(vault: Vault, value: string): boolean {
  try {
    vault.decrypt(value);
    return true;
  } catch {
    return false;
  }
}
