import { userLabel, type AnySql, type Role } from "../auth/users.js";
import { RELEASABLE, type ActionLevel } from "../connectors/types.js";
import { accessLookup, expandGrants, grantLevelOf, listGrants, listSourceAccess } from "../mcp/grants.js";
import { loadAreaLimits } from "../mcp/limits.js";
import { globalLevelFor, type AccessMode } from "../shared/access.js";
import type { Source, SourceObjectDetails } from "../sources/sources.js";

/** Rechte aller Personen pro Quelle, für Prüfbericht und Zugriffsprüfung (KONZEPT.md, Abschnitte 10 und 17). */

export interface PersonRights {
  userId: string;
  name: string;
  role: Role;
  active: boolean;
  lastLoginAt: Date | null;
  sources: {
    sourceId: string;
    mode: AccessMode;
    /** Vergebbare Objekte: freigegeben und nicht verschwunden. */
    total: number;
    /** Objekte, auf denen die Person etwas darf. */
    levels: { objectId: string; level: ActionLevel }[];
  }[];
}

export async function loadPersonRights(
  sql: AnySql,
  sources: Pick<Source, "id">[],
  objectsBySource: Map<string, SourceObjectDetails[]>,
): Promise<PersonRights[]> {
  const [grants, sourceAccess, limits] = await Promise.all([listGrants(sql), listSourceAccess(sql), loadAreaLimits(sql)]);
  const accessOf = accessLookup(sourceAccess);
  const expanded = expandGrants(grants, [...objectsBySource.values()].flat());
  const users = await sql<{ id: string; email: string; display_name: string | null; role: Role; active: boolean; last_login_at: Date | null }[]>`
    select id, email, display_name, role, active, last_login_at from users where password_hash is not null or active
    order by lower(coalesce(display_name, email))`;

  return users.map((user) => {
    const own = new Map(expanded.filter((grant) => grant.userId === user.id).map((grant) => [grant.objectId, grant]));
    return {
      userId: user.id,
      name: userLabel({ displayName: user.display_name, email: user.email }),
      role: user.role,
      active: user.active,
      lastLoginAt: user.last_login_at,
      sources: sources.map((source) => {
        const objects = (objectsBySource.get(source.id) ?? []).filter((object) => RELEASABLE.includes(object.classification) && !object.missingSince);
        const mode = accessOf(user.id, source.id);
        const levels = objects.flatMap((object) => {
          const level = mode === "global" ? globalLevelFor(object, limits.get(object.id)?.level ?? null, user.id) : grantLevelOf(own.get(object.id));
          return level ? [{ objectId: object.id, level }] : [];
        });
        return { sourceId: source.id, mode, total: objects.length, levels };
      }),
    };
  });
}
