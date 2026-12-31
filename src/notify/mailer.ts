import nodemailer from "nodemailer";
import { BLOCKED_MESSAGE, isBlockedError, outboundGuardActive } from "../safety/outbound.js";
import type { SmtpConfig } from "./settings.js";

/**
 * E-Mail über den SMTP-Server des Kunden (nodemailer). Nur Text, keine Anhänge, kein Zugriff auf Dateien oder URLs.
 * Das Zertifikat muss gültig sein; ohne Verschlüsselung geht es nur bei Einstellung "none" (lokale Testserver).
 */

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
}

const TIMEOUT_MS = 15_000;

function transport(config: SmtpConfig) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === "tls",
    requireTLS: config.security === "starttls",
    ignoreTLS: config.security === "none",
    auth: config.user ? { user: config.user, pass: config.password ?? "" } : undefined,
    tls: { rejectUnauthorized: true, servername: config.host },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

/** Verbindung und Anmeldung prüfen, ohne etwas zu senden. Wirft mit verständlicher Meldung. */
export async function verifySmtp(config: SmtpConfig): Promise<void> {
  const smtp = transport(config);
  try {
    await smtp.verify();
  } catch (error) {
    throw new Error(smtpErrorMessage(error));
  } finally {
    smtp.close();
  }
}

/** Sendet eine Mail. Liefert die Antwort des Servers (z.B. "250 OK"). */
export async function sendMail(config: SmtpConfig, mail: OutgoingMail): Promise<string> {
  const smtp = transport(config);
  try {
    const info = await smtp.sendMail({
      from: { name: config.fromName, address: config.fromAddress },
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      headers: { "Auto-Submitted": "auto-generated", "X-Mailer": "Data Town" },
    });
    if (info.rejected.length > 0) throw new Error(`Empfänger abgelehnt: ${info.rejected.join(", ")}`);
    return String(info.response ?? "angenommen");
  } catch (error) {
    throw new Error(smtpErrorMessage(error));
  } finally {
    smtp.close();
  }
}

export function smtpErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "";
  // nodemailer löst Namen selbst auf und meldet unbekannte anders als interne.
  if (isBlockedError(error) || (outboundGuardActive() && /EDNS|ENOTFOUND|EAI_AGAIN|ENODATA/.test(`${code} ${raw}`))) return BLOCKED_MESSAGE;
  if (code === "EAUTH") return `Anmeldung abgelehnt: ${raw}`;
  if (code === "ESOCKET" && /certificate|self[- ]signed|CERT/i.test(raw)) return `Zertifikat ungültig: ${raw}`;
  if (code === "ECONNECTION" || code === "ETIMEDOUT" || /ECONNREFUSED|ENOTFOUND|timeout/i.test(raw)) {
    return `Server nicht erreichbar: ${raw}`;
  }
  return raw.slice(0, 300);
}
