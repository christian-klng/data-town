import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { appendAuditTx } from "../../audit/audit.js";
import { userLabel } from "../../auth/users.js";
import { listAnswers, saveAnswer } from "../../security/answers.js";
import { buildSecurityOverview } from "../../security/overview.js";
import { SECURITY_ANSWER_VALUES, securityQuestion } from "../../shared/security.js";
import { firstIssue, requireRole, type AppDeps } from "../context.js";

/** Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17): Admins und Prüfer lesen, das Quiz beantworten nur Admins. */

const answerSchema = z.object({
  question: z.string(),
  answer: z.enum(SECURITY_ANSWER_VALUES, "Bitte eine Antwort wählen."),
  note: z.string().trim().max(500, "Die Notiz darf höchstens 500 Zeichen lang sein.").optional(),
});

export function registerSecurityRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get("/api/security", async (request, reply) => {
    if (!(await requireRole(request, reply, deps, ["admin", "pruefer"]))) return;
    return reply.send(await buildSecurityOverview(deps.sql, deps.config));
  });

  app.post<{ Body: unknown }>("/api/admin/security/answers", async (request, reply) => {
    const session = await requireRole(request, reply, deps, ["admin"]);
    if (!session) return;
    const parsed = answerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid", message: firstIssue(parsed.error) });
    const { answer } = parsed.data;
    const question = securityQuestion(parsed.data.question);
    if (!question) return reply.code(404).send({ error: "not_found", message: "Diese Frage gibt es nicht." });
    const note = parsed.data.note || null;
    if (question.noteRequired && answer !== "no" && !note) {
      return reply.code(400).send({ error: "note_required", message: `Bitte ausfüllen: ${question.noteLabel}` });
    }
    await deps.sql.begin(async (tx) => {
      await saveAnswer(tx, {
        question: question.id,
        answer,
        note,
        userId: session.user.id,
        userLabel: userLabel(session.user),
        validMonths: question.validMonths,
      });
      // Die Notiz steht nur an der Antwort, sie kann Namen enthalten.
      await appendAuditTx(tx, {
        category: "admin",
        action: "security.answered",
        actorUserId: session.user.id,
        actorLabel: userLabel(session.user),
        targetType: "security_question",
        targetId: question.id,
        details: { number: question.number, question: question.text, answer: question.answers[answer] },
      });
    });
    return reply.send({ answers: await listAnswers(deps.sql) });
  });
}
