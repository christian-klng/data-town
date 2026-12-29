import { createHash } from "node:crypto";
import type postgres from "postgres";
import { loadPersonRights } from "../audit/rights.js";
import type { AnySql } from "../auth/users.js";
import { levelAllows } from "../connectors/types.js";
import { listMcps, TEMPLATE_LABELS } from "../mcp/mcps.js";
import type { AccessReviewPerson, AccessReviewSummary } from "../shared/security.js";
import { listObjects, listSources } from "../sources/sources.js";

/**
 * Zugriffsprüfung (KONZEPT.md, Abschnitt 17): Ein Admin geht die Rechte aller aktiven Personen durch. Gespeichert wird
 * der Stand, den er gesehen hat. Der Prüfwert je Person stellt sicher, dass sich dazwischen nichts geändert hat.
 */

export const REVIEW_VALID_MONTHS = 3;

type StoredPerson = Omit<AccessReviewPerson, "change">;

async function currentState(sql: AnySql): Promise<StoredPerson[]> {
  const [sources, mcps] = await Promise.all([listSources(sql), listMcps(sql)]);
  const objects = new Map(await Promise.all(sources.map(async (source) => [source.id, await listObjects(sql, source.id)] as const)));
  const people = (await loadPersonRights(sql, sources, objects)).filter((person) => person.active);
  return people.map((person) => {
    const own = mcps.filter((mcp) => mcp.userId === person.userId).sort((a, b) => a.id.localeCompare(b.id));
    const fingerprint = {
      role: person.role,
      sources: person.sources
        .map((source) => ({
          id: source.sourceId,
          mode: source.mode,
          levels: source.levels.map((entry) => `${entry.objectId}:${entry.level}`).sort(),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      mcps: own.map((mcp) => [
        mcp.id,
        mcp.name,
        mcp.status,
        mcp.template,
        [...mcp.customActions].sort(),
        mcp.sourceIds && [...mcp.sourceIds].sort(),
        Object.entries(mcp.objectLevels).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    };
    return {
      userId: person.userId,
      name: person.name,
      role: person.role,
      lastLoginAt: person.lastLoginAt?.toISOString() ?? null,
      hash: createHash("sha256").update(JSON.stringify(fingerprint)).digest("hex"),
      sources: person.sources.map((source) => {
        const count = (level: "read" | "draft" | "execute") => source.levels.filter((entry) => levelAllows(entry.level, level)).length;
        return {
          sourceId: source.sourceId,
          name: sources.find((entry) => entry.id === source.sourceId)?.name ?? "",
          mode: source.mode,
          total: source.total,
          read: count("read"),
          write: count("draft"),
          execute: count("execute"),
        };
      }),
      mcps: own.map((mcp) => ({ name: mcp.name, template: TEMPLATE_LABELS[mcp.template], status: mcp.status })),
    };
  });
}

/** Aktueller Stand, mit Vergleich zur letzten Prüfung. */
export async function reviewState(sql: AnySql): Promise<AccessReviewPerson[]> {
  const people = await currentState(sql);
  const [last] = await sql<{ people: StoredPerson[] }[]>`select people from access_reviews order by id desc limit 1`;
  const before = last ? new Map(last.people.map((person) => [person.userId, person.hash])) : null;
  return people.map((person) => {
    const known = before?.get(person.userId);
    return { ...person, change: !before ? null : known === undefined ? "new" : known === person.hash ? "same" : "changed" };
  });
}

/** Speichert die Prüfung, wenn `seen` (Prüfwert je Person) noch genau dem aktuellen Stand entspricht. */
export async function saveReview(tx: AnySql, seen: Record<string, string>, by: { id: string; label: string }): Promise<number | null> {
  const people = await currentState(tx);
  if (people.length !== Object.keys(seen).length || people.some((person) => seen[person.userId] !== person.hash)) return null;
  await tx`
    insert into access_reviews (reviewed_by, reviewed_by_label, valid_until, people)
    values (${by.id}, ${by.label}, now() + make_interval(months => ${REVIEW_VALID_MONTHS}), ${tx.json(people as unknown as postgres.JSONValue)})`;
  return people.length;
}

export async function lastReview(sql: AnySql, now = new Date()): Promise<AccessReviewSummary | null> {
  const [row] = await sql<{ reviewed_by_label: string; reviewed_at: Date; valid_until: Date; people: number }[]>`
    select reviewed_by_label, reviewed_at, valid_until, jsonb_array_length(people) as people from access_reviews order by id desc limit 1`;
  if (!row) return null;
  return {
    reviewedBy: row.reviewed_by_label,
    reviewedAt: row.reviewed_at.toISOString(),
    validUntil: row.valid_until.toISOString(),
    expired: row.valid_until <= now,
    people: row.people,
  };
}
