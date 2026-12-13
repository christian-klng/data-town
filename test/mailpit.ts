/**
 * Zugriff auf den Test-Mailserver Mailpit aus dev/docker-compose.yml (in CI als Dienst gestartet).
 * SMTP ohne Verschlüsselung auf 1025, API auf 8025.
 */

export const MAILPIT_SMTP_HOST = process.env.TEST_SMTP_HOST ?? "127.0.0.1";
export const MAILPIT_SMTP_PORT = Number(process.env.TEST_SMTP_PORT ?? 1025);
export const MAILPIT_API = process.env.TEST_MAILPIT_URL ?? "http://127.0.0.1:8025";

export interface MailpitMessage {
  id: string;
  to: string[];
  subject: string;
  text: string;
}

export async function clearMailpit(): Promise<void> {
  const response = await fetch(`${MAILPIT_API}/api/v1/messages`, { method: "DELETE" });
  if (!response.ok) throw new Error(`Mailpit nicht erreichbar (${response.status}). Läuft dev/docker-compose.yml?`);
}

/** Alle Mails, neueste zuerst, mit Text. */
export async function mailpitMessages(): Promise<MailpitMessage[]> {
  const list = (await (await fetch(`${MAILPIT_API}/api/v1/messages?limit=200`)).json()) as {
    messages: { ID: string; To: { Address: string }[]; Subject: string }[];
  };
  return Promise.all(
    list.messages.map(async (message) => {
      const full = (await (await fetch(`${MAILPIT_API}/api/v1/message/${message.ID}`)).json()) as { Text: string };
      return { id: message.ID, to: message.To.map((to) => to.Address), subject: message.Subject, text: full.Text };
    }),
  );
}
