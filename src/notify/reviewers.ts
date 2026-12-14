import type postgres from "postgres";
import { appendAuditTx } from "../audit/audit.js";
import { enqueue } from "./outbox.js";
import { getNotificationView } from "./settings.js";

/**
 * Mails an Prüfer (KONZEPT.md, Abschnitt 10, „Prüfer-Ansicht“): nur, wenn sie handeln müssen oder eine Kontrolle
 * umgangen wurde. Alarm-Mails bekommen Prüfer nicht.
 * - „waiting“: Etwas wartet auf ihre Freigabe, weil es keinen weiteren Admin gibt (oder es immer ein Prüfer ist,
 *   wie bei der Löschfrist).
 * - „unreviewed“: Etwas wurde ohne zweite Person freigegeben und ist markiert.
 * Inhalt wie bei Alarmen: keine Inhalte, keine Objektnamen, keine Parameter. Nur Text, auf Deutsch.
 */

export type ReviewerNotice = "waiting" | "unreviewed";

export interface ReviewerMessage {
  kind: ReviewerNotice;
  /** Kurz, für das Protokoll, z.B. „mcp.created“. */
  occasion: string;
  /** Ein Satz, was passiert ist. */
  text: string;
  /** Pfad in der App, z.B. „/?person=…“. */
  path: string;
  /** Diese Personen bekommen keine Mail (z.B. der Prüfer, der selbst gehandelt hat). */
  exclude?: string[];
}

/** Gibt es außer den genannten Personen keinen Admin, aber einen Prüfer? Dann wartet etwas auf einen Prüfer. */
export async function waitsForReviewer(tx: postgres.TransactionSql, exclude: string[]): Promise<boolean> {
  const [row] = await tx<{ admins: number; pruefer: number }[]>`
    select count(*) filter (where role = 'admin')::int as admins, count(*) filter (where role = 'pruefer')::int as pruefer
    from users where active and password_hash is not null and not (id = any(${exclude}::uuid[]))`;
  return (row?.admins ?? 0) === 0 && (row?.pruefer ?? 0) > 0;
}

/** Legt die Mails in den Postausgang und vermerkt das im Protokoll. Liefert die Zahl der Empfänger. */
export async function notifyReviewers(tx: postgres.TransactionSql, publicUrl: string | undefined, message: ReviewerMessage): Promise<number> {
  const reviewers = await tx<{ id: string; email: string }[]>`
    select id, email from users
    where role = 'pruefer' and active and password_hash is not null and not (id = any(${message.exclude ?? []}::uuid[]))`;
  if (reviewers.length === 0) return 0;
  const settings = await getNotificationView(tx);
  const subject = message.kind === "waiting" ? "[Data Town] Wartet auf Ihre Freigabe" : "[Data Town] Freigabe ohne zweite Person";
  const link = `${(publicUrl ?? "").replace(/\/$/, "")}${message.path}`;
  const body = [
    message.text,
    "",
    message.kind === "waiting"
      ? "Es gibt keinen weiteren Admin. Deshalb geben Sie als Prüfer frei oder lehnen ab."
      : "Es gab keine zweite Person, die hätte freigeben können. Der Vorgang ist in der App markiert und steht im Protokoll.",
    "",
    `Details nach der Anmeldung: ${link}`,
  ].join("\n");
  if (settings.email.configured) {
    for (const reviewer of reviewers) {
      await enqueue(tx, { channel: "email", purpose: "reviewer", recipient: reviewer.email, subject, body });
    }
  }
  await appendAuditTx(tx, {
    category: "system",
    action: "reviewers.notified",
    actorLabel: "System",
    details: {
      kind: message.kind,
      occasion: message.occasion,
      recipients: reviewers.length,
      ...(settings.email.configured ? {} : { status: "not_configured" }),
    },
  });
  return reviewers.length;
}
