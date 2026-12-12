import type { Sql } from "../db/client.js";
import { normalizeCode, randomToken, readableCode, sha256Hex } from "../crypto/tokens.js";
import type { Logger } from "../logger.js";

/**
 * Ersteinrichtung: Solange keine Einrichtung abgeschlossen ist, erzeugt die App bei jedem Start einen
 * Einrichtungscode und schreibt ihn ins Log (in Coolify unter "Logs" von "web" sichtbar).
 * Wer den Code kennt, darf den IdP eintragen und sich als erster Admin anmelden.
 */

const MAX_FAILED_ATTEMPTS = 10;
const LOCK_MINUTES = 15;
const SETUP_SESSION_MINUTES = 30;

export async function isSetupComplete(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ completed: boolean }[]>`select completed_at is not null as completed from setup_state`;
  return row?.completed === true;
}

/** Erzeugt einen neuen Code, falls die Einrichtung noch offen ist. Liefert ihn zurück (für Tests). */
export async function ensureSetupCode(sql: Sql, logger: Logger): Promise<string | null> {
  if (await isSetupComplete(sql)) return null;
  const code = readableCode();
  await sql`
    update setup_state set code_hash = ${sha256Hex(normalizeCode(code))}, code_created_at = now(),
      failed_attempts = 0, locked_until = null`;
  logger.warn(
    { setupCode: code },
    `Ersteinrichtung offen. Einrichtungscode: ${code} – im Browser die Adresse dieser Instanz öffnen und den Code eingeben.`,
  );
  return code;
}

export type CodeCheck = { ok: true; token: string } | { ok: false; reason: "invalid" | "locked" | "completed" };

/** Prüft den Code. Nach zu vielen Fehlversuchen wird für 15 Minuten gesperrt. */
export async function verifySetupCode(sql: Sql, code: string): Promise<CodeCheck> {
  return sql.begin(async (tx) => {
    const [state] = await tx<
      { completed_at: Date | null; code_hash: string | null; failed_attempts: number; locked: boolean }[]
    >`select completed_at, code_hash, failed_attempts, coalesce(locked_until > now(), false) as locked
      from setup_state for update`;
    if (!state || state.completed_at) return { ok: false, reason: "completed" } as const;
    if (state.locked) return { ok: false, reason: "locked" } as const;

    if (!state.code_hash || sha256Hex(normalizeCode(code)) !== state.code_hash) {
      const attempts = state.failed_attempts + 1;
      if (attempts >= MAX_FAILED_ATTEMPTS) {
        await tx`update setup_state set failed_attempts = 0,
          locked_until = now() + make_interval(mins => ${LOCK_MINUTES})`;
      } else {
        await tx`update setup_state set failed_attempts = ${attempts}`;
      }
      return { ok: false, reason: "invalid" } as const;
    }

    await tx`update setup_state set failed_attempts = 0`;
    const token = randomToken();
    await tx`
      insert into setup_sessions (token_hash, expires_at)
      values (${sha256Hex(token)}, now() + make_interval(mins => ${SETUP_SESSION_MINUTES}))`;
    return { ok: true, token } as const;
  });
}

export async function hasSetupSession(sql: Sql, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const [row] = await sql<{ valid: boolean }[]>`
    select exists (
      select 1 from setup_sessions s, setup_state st
      where s.token_hash = ${sha256Hex(token)} and s.expires_at > now() and st.completed_at is null
    ) as valid`;
  return row?.valid === true;
}

/** Schließt die Einrichtung ab: Code und Einrichtungssitzungen werden ungültig. */
export async function completeSetup(sql: Sql): Promise<void> {
  await sql`update setup_state set completed_at = now(), code_hash = null`;
  await sql`delete from setup_sessions`;
}
