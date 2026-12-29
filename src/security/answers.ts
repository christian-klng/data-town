import type { AnySql } from "../auth/users.js";
import { securityQuestion, type SecurityAnswer, type SecurityAnswerValue } from "../shared/security.js";

/** Antworten aus dem Quiz (KONZEPT.md, Abschnitt 17). Es gilt die neueste pro Frage, ältere bleiben als Nachweis. */

interface AnswerRow {
  question: string;
  answer: SecurityAnswerValue;
  note: string | null;
  answered_by_label: string;
  answered_at: Date;
  valid_until: Date;
}

export async function listAnswers(sql: AnySql, now = new Date()): Promise<SecurityAnswer[]> {
  const rows = await sql<AnswerRow[]>`
    select distinct on (question) question, answer, note, answered_by_label, answered_at, valid_until
    from security_answers order by question, id desc`;
  return rows
    .filter((row) => securityQuestion(row.question))
    .map((row) => ({
      question: row.question,
      answer: row.answer,
      note: row.note,
      answeredBy: row.answered_by_label,
      answeredAt: row.answered_at.toISOString(),
      validUntil: row.valid_until.toISOString(),
      expired: row.valid_until <= now,
    }));
}

export async function saveAnswer(
  tx: AnySql,
  input: { question: string; answer: SecurityAnswerValue; note: string | null; userId: string; userLabel: string; validMonths: number },
): Promise<void> {
  await tx`
    insert into security_answers (question, answer, note, answered_by, answered_by_label, valid_until)
    values (${input.question}, ${input.answer}, ${input.note}, ${input.userId}, ${input.userLabel},
      now() + make_interval(months => ${input.validMonths}))`;
}
