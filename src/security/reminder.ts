import type postgres from "postgres";
import { appendAuditTx } from "../audit/audit.js";
import { SECURITY_TASK_RULE, SECURITY_TASK_SUBJECT } from "../alarms/tasks.js";
import type { Sql } from "../db/client.js";
import { securityQuestion } from "../shared/security.js";
import { lastReview } from "./access-review.js";
import { listAnswers } from "./answers.js";

/**
 * Erinnerung (KONZEPT.md, Abschnitt 17): Sind Antworten oder die Zugriffsprüfung abgelaufen, gibt es dazu genau eine
 * offene Aufgabe. Sie schließt sich selbst, sobald alles wieder bestätigt ist. Nie beantwortete Fragen erinnern nicht.
 */
export async function syncSecurityTask(tx: postgres.TransactionSql, now = new Date()): Promise<void> {
  const [answers, review] = await Promise.all([listAnswers(tx, now), lastReview(tx, now)]);
  const numbers = answers
    .filter((answer) => answer.expired)
    .map((answer) => securityQuestion(answer.question)!.number)
    .sort((a, b) => a - b);
  const items = [...numbers.map((number) => `Frage ${number}`), ...(review?.expired ? ["Zugriffsprüfung"] : [])];
  const [open] = await tx<{ id: string; title: string; details: { items?: string[] } }[]>`
    select id, title, details from tasks where rule = ${SECURITY_TASK_RULE} and status = 'open' for update`;

  if (items.length === 0) {
    if (!open) return;
    const note = "Alles wieder bestätigt.";
    await tx`update tasks set status = 'done', done_at = now(), done_by_label = 'System', done_note = ${note} where id = ${open.id}`;
    await appendAuditTx(tx, {
      category: "system",
      action: "task.done",
      actorLabel: "System",
      targetType: "task",
      targetId: open.id,
      details: { title: open.title, note },
    });
    return;
  }

  const title = `Sicherheits-Übersicht: ${items.length === 1 ? "1 Punkt" : `${items.length} Punkte`} neu bestätigen`;
  const details = { items, measured: `Abgelaufen: ${items.join(", ")}` };
  if (!open) {
    const [created] = await tx<{ id: string }[]>`
      insert into tasks (rule, subject_type, subject_id, title, details)
      values (${SECURITY_TASK_RULE}, 'security', ${SECURITY_TASK_SUBJECT}, ${title}, ${tx.json(details)})
      on conflict do nothing returning id`;
    if (!created) return;
    await appendAuditTx(tx, {
      category: "system",
      action: "task.created",
      actorLabel: "System",
      targetType: "task",
      targetId: created.id,
      details: { rule: SECURITY_TASK_RULE, subject: items.join(", ") },
    });
    return;
  }
  const before = open.details.items ?? [];
  if (before.join() === items.join()) return;
  await tx`update tasks set title = ${title}, details = ${tx.json(details)} where id = ${open.id}`;
}

export async function remindSecurity(sql: Sql, now = new Date()): Promise<void> {
  await sql.begin((tx) => syncSecurityTask(tx, now));
}
