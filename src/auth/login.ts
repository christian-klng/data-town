import { appendAudit, appendAuditTx } from "../audit/audit.js";
import type { Sql } from "../db/client.js";
import { completeSetup, isSetupComplete } from "../setup/setup.js";
import { hasMfa, type IdpConfig } from "./idp.js";
import type { IdentityClaims, LoginPurpose } from "./oidc.js";
import { toUser, userLabel, type User, type UserRow } from "./users.js";

export type LoginOutcome =
  | { ok: true; user: User; mfa: boolean }
  | { ok: false; code: "inactive" | "mfa_required" | "setup_open" | "setup_done" };

/**
 * Entscheidet nach erfolgreicher Anmeldung beim IdP, ob und als wer jemand in die App darf.
 * - Einrichtung: Die Person wird erster Admin, die Einrichtung ist danach abgeschlossen.
 * - Normaler Login: Unbekannte Personen werden als Mitarbeiter angelegt.
 * - Admins brauchen einen vom IdP bestätigten zweiten Faktor, sofern das nicht abgeschaltet ist.
 * Jeder Ausgang landet im Audit-Log.
 */
export async function handleIdentity(
  sql: Sql,
  idp: IdpConfig,
  purpose: LoginPurpose,
  identity: IdentityClaims,
): Promise<LoginOutcome> {
  const mfa = hasMfa(identity.amr);
  const label = identity.name || identity.email || identity.subject;
  const setupComplete = await isSetupComplete(sql);

  const fail = async (code: "inactive" | "mfa_required" | "setup_open" | "setup_done", userId: string | null) => {
    await appendAudit(sql, {
      category: "login",
      action: "login.failed",
      actorUserId: userId,
      actorLabel: label,
      details: { reason: code, purpose, mfa },
    });
    return { ok: false, code } as const;
  };

  if (purpose === "setup") {
    if (setupComplete) return fail("setup_done", null);
    if (idp.requireAdminMfa && !mfa) return fail("mfa_required", null);

    const user = await sql.begin(async (tx) => {
      const [row] = await tx<UserRow[]>`
        insert into users (issuer, subject, email, display_name, role, active, last_login_at)
        values (${identity.issuer}, ${identity.subject}, ${identity.email}, ${identity.name}, 'admin', true, now())
        on conflict (issuer, subject) do update set
          email = excluded.email, display_name = excluded.display_name,
          role = 'admin', active = true, last_login_at = now()
        returning *`;
      const created = toUser(row!);
      await appendAuditTx(tx, {
        category: "admin",
        action: "setup.completed",
        actorUserId: created.id,
        actorLabel: userLabel(created),
        targetType: "user",
        targetId: created.id,
        details: { role: "admin" },
      });
      await appendAuditTx(tx, {
        category: "login",
        action: "login.success",
        actorUserId: created.id,
        actorLabel: userLabel(created),
        details: { role: created.role, mfa, purpose },
      });
      return created;
    });
    await completeSetup(sql);
    return { ok: true, user, mfa };
  }

  if (!setupComplete) return fail("setup_open", null);

  const [existing] = await sql<UserRow[]>`
    select * from users where issuer = ${identity.issuer} and subject = ${identity.subject}`;

  let user: User;
  if (!existing) {
    const [row] = await sql<UserRow[]>`
      insert into users (issuer, subject, email, display_name)
      values (${identity.issuer}, ${identity.subject}, ${identity.email}, ${identity.name})
      returning *`;
    user = toUser(row!);
    await appendAudit(sql, {
      category: "system",
      action: "user.created",
      actorUserId: user.id,
      actorLabel: userLabel(user),
      targetType: "user",
      targetId: user.id,
      details: { role: user.role, source: "erster Login" },
    });
  } else {
    // Name und E-Mail kommen immer frisch vom IdP.
    const [row] = await sql<UserRow[]>`
      update users set email = ${identity.email}, display_name = ${identity.name}
      where id = ${existing.id} returning *`;
    user = toUser(row!);
  }

  if (!user.active) return fail("inactive", user.id);
  if (user.role === "admin" && idp.requireAdminMfa && !mfa) return fail("mfa_required", user.id);

  await sql`update users set last_login_at = now() where id = ${user.id}`;
  await appendAudit(sql, {
    category: "login",
    action: "login.success",
    actorUserId: user.id,
    actorLabel: userLabel(user),
    details: { role: user.role, mfa, purpose },
  });
  return { ok: true, user, mfa };
}
