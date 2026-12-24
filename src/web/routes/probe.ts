import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAudit } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { parseTarget, probe } from "../../sources/probe.js";
import { firstIssue, requireRole, type AppDeps } from "../context.js";

/**
 * „Anbindung prüfen“ (KONZEPT.md, Abschnitt 5): Admins prüfen einen Server, für den es noch keine Quelle gibt.
 * Im Log stehen Person und Ergebnis, nie Adresse oder Text. Gespeichert wird sonst nichts.
 */

const MAX_PROBES = 10;
const WINDOW_MS = 10 * 60 * 1000;

const bodySchema = z.object({
  address: z.string().trim().min(1, "Bitte die Adresse des Servers angeben.").max(500, "Die Adresse ist zu lang."),
  purpose: z.string().trim().min(1, "Bitte kurz beschreiben, was angebunden werden soll.").max(1000, "Die Beschreibung ist zu lang."),
});

export function registerProbeRoutes(app: FastifyInstance, deps: AppDeps): void {
  /** Zeitpunkte der letzten Prüfungen, für die ganze Instanz. */
  let recent: number[] = [];

  app.post<{ Body: unknown }>("/api/admin/sources/probe", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const target = parseTarget(parsed.data.address);
    if (typeof target === "string") return reply.code(400).send({ error: "invalid", message: target });

    const now = Date.now();
    recent = recent.filter((at) => now - at < WINDOW_MS);
    if (recent.length >= MAX_PROBES) {
      return reply.code(429).send({ error: "too_many", message: `Höchstens ${MAX_PROBES} Prüfungen in 10 Minuten. Bitte später erneut versuchen.` });
    }
    recent.push(now);

    const result = await probe(target, parsed.data.purpose, {
      managed: deps.config.DATA_TOWN_MANAGED === true,
      version: deps.config.APP_VERSION,
      ...deps.probe,
    });
    await appendAudit(deps.sql, {
      category: "admin",
      action: "source.probed",
      actorUserId: session.user.id,
      actorLabel: userLabel(session.user),
      details: { outcome: result.outcome, found: result.found },
    });
    return reply.send({ checks: result.checks, report: result.report });
  });
}
