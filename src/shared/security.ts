/**
 * Fragen der Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17). Geteilt von Oberfläche und Server, damit beide dieselben
 * Fragen und Antworten kennen. Ohne fremde Abhängigkeiten.
 *
 * Die Kennungen stehen in der Datenbank (security_answers) und dürfen sich nicht ändern.
 */

import type { AccessMode } from "./access.js";

export type SecurityAnswerValue = "yes" | "partly" | "no";
export const SECURITY_ANSWER_VALUES = ["yes", "partly", "no"] as const;

export type SecurityGroup = "operation" | "organization" | "devices";

export const SECURITY_GROUP_LABELS: Record<SecurityGroup, string> = {
  operation: "Betrieb",
  organization: "Organisation",
  devices: "Geräte",
};

export interface SecurityQuestion {
  id: string;
  number: number;
  group: SecurityGroup;
  text: string;
  /** Erklärung für den Tooltip. */
  info: string;
  answers: Record<SecurityAnswerValue, string>;
  /** Beschriftung der Notiz. */
  noteLabel: string;
  /** „Wer …?“: Ohne Notiz ist die Frage nur mit „no“ beantwortet. */
  noteRequired?: boolean;
  validMonths: number;
}

const YES_NO = { yes: "Ja", partly: "Teilweise", no: "Nein" };
const NOTE = "Notiz";

export const SECURITY_QUESTIONS: readonly SecurityQuestion[] = [
  {
    id: "master-key",
    number: 1,
    group: "operation",
    text: "Liegt der Hauptschlüssel getrennt von den Backups?",
    info: "Ohne den Hauptschlüssel sind die gespeicherten Zugangsdaten verloren. Liegt er neben den Backups, schützt ihre Verschlüsselung nicht mehr.",
    answers: { yes: "Ja, getrennt gesichert", partly: "Gesichert, aber am selben Ort", no: "Nicht gesichert" },
    noteLabel: "Wo liegt er? (nicht den Schlüssel selbst eintragen)",
    validMonths: 12,
  },
  {
    id: "daily-backups",
    number: 2,
    group: "operation",
    text: "Laufen tägliche Backups, auch außerhalb des Servers?",
    info: "Gemeint sind die täglichen Backups der Datenbank, z.B. in Coolify oder per Cron. Data Town sieht sie nicht. Die eigenen Backups vor Updates liegen auf demselben Server und schützen nicht vor dessen Ausfall.",
    answers: { yes: "Ja, auch außerhalb des Servers", partly: "Ja, aber nur auf dem Server", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "restore-test",
    number: 3,
    group: "operation",
    text: "Wann wurde die Wiederherstellung zuletzt geprobt?",
    info: "Ein Backup hilft nur, wenn es sich einspielen lässt. Empfohlen ist eine Probe pro Jahr.",
    answers: { yes: "In den letzten 12 Monaten", partly: "Vor längerer Zeit", no: "Noch nie" },
    noteLabel: "Wann und von wem?",
    validMonths: 12,
  },
  {
    id: "server-access",
    number: 4,
    group: "operation",
    text: "Wer hat Zugang zu Server, Datenbank und Verwaltung (z.B. Coolify), und nutzen alle einen zweiten Faktor?",
    info: "Wer hier Zugang hat, kommt an allen Regeln von Data Town vorbei. Es sollten so wenige Personen wie möglich sein.",
    answers: { yes: "Alle mit zweitem Faktor", partly: "Nicht alle mit zweitem Faktor", no: "Nicht geklärt" },
    noteLabel: "Wer hat Zugang?",
    noteRequired: true,
    validMonths: 12,
  },
  {
    id: "disk-encryption",
    number: 5,
    group: "operation",
    text: "Sind Serverplatte und Backups verschlüsselt?",
    info: "Data Town verschlüsselt nur Zugangsdaten. Protokoll, Rechte und Namen der Objekte stehen unverschlüsselt in der Datenbank und in den Backups.",
    answers: { yes: "Ja, beides", partly: "Nur eines von beiden", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "server-hardening",
    number: 6,
    group: "operation",
    text: "Sind nur nötige Ports offen, und wird der Server aktualisiert?",
    info: "Von außen reichen für Data Town die Ports 80 und 443. Betriebssystem, Docker und Proxy bzw. Coolify brauchen regelmäßig Updates.",
    answers: { yes: "Ja, beides", partly: "Nur eines von beiden", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "test-systems",
    number: 7,
    group: "operation",
    text: "Sind Testsysteme getrennt und ohne echte Daten?",
    info: "Gibt es keine Testsysteme, ist die Antwort Ja.",
    answers: YES_NO,
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "access-rules",
    number: 8,
    group: "organization",
    text: "Gibt es Regeln, wer welche Zugriffe bekommt?",
    info: "Zum Beispiel: wer Zugriffe beantragt, wer sie genehmigt und was beim Austritt geschieht. Ob die Zugriffe geprüft wurden, zeigt oben die Karte „Zugriffsprüfung“.",
    answers: { yes: "Ja, schriftlich", partly: "Ja, aber nicht schriftlich", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "responsibility",
    number: 9,
    group: "organization",
    text: "Wer ist für Sicherheit und Datenschutz zuständig?",
    info: "Zum Beispiel IT-Leitung und Datenschutzbeauftragte. Im Ernstfall muss klar sein, wer entscheidet.",
    answers: { yes: "Für beides benannt", partly: "Nur für eines benannt", no: "Niemand benannt" },
    noteLabel: "Wer?",
    noteRequired: true,
    validMonths: 12,
  },
  {
    id: "incident-plan",
    number: 10,
    group: "organization",
    text: "Gibt es einen Notfallplan, und wurde er geübt?",
    info: "Er sollte auch festlegen, wer den Not-Aus auslöst, wer informiert wird und wie der Betrieb weitergeht, wenn Data Town ausfällt.",
    answers: { yes: "Vorhanden und geübt", partly: "Vorhanden, nicht geübt", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "risk-assessment",
    number: 11,
    group: "organization",
    text: "Wurden die Risiken des KI-Zugriffs bewertet?",
    info: "Zum Beispiel in einer Datenschutz-Folgenabschätzung: Welche Daten sieht die KI, was kann schiefgehen, was wird dagegen getan?",
    answers: YES_NO,
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "vendors",
    number: 12,
    group: "organization",
    text: "Sind die Anbieter geprüft und AVVs geschlossen?",
    info: "AVV: Vertrag zur Auftragsverarbeitung. Die Anbieter, die Data Town kennt, stehen oben unter „Anbieter“. Dazu kommt der Betreiber des Servers.",
    answers: { yes: "Ja, für alle", partly: "Für einige", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "training",
    number: 13,
    group: "organization",
    text: "Sind die Mitarbeiter geschult?",
    info: "Zum Umgang mit KI, mit personenbezogenen Daten und mit verdächtigen Mails.",
    answers: { yes: "Ja, alle", partly: "Einige", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "confidentiality",
    number: 14,
    group: "organization",
    text: "Sind Vertraulichkeitserklärungen unterschrieben und neue Mitarbeiter überprüft?",
    info: "Überprüft heißt: Angaben und Eignung vor der Einstellung geprüft, soweit rechtlich zulässig.",
    answers: { yes: "Ja, beides", partly: "Nur eines von beiden", no: "Nein" },
    noteLabel: NOTE,
    validMonths: 12,
  },
  {
    id: "devices",
    number: 15,
    group: "devices",
    text: "Haben alle Geräte Festplattenverschlüsselung, Virenschutz, Angriffserkennung und zentrale Verwaltung?",
    info: "Angriffserkennung auf Geräten heißt oft EDR. Gemeint sind alle Geräte, auf denen KI-Werkzeuge mit Data Town verbunden sind.",
    answers: { yes: "Ja, alles auf allen Geräten", partly: "Teilweise", no: "Nein" },
    noteLabel: "Was fehlt?",
    validMonths: 12,
  },
];

export function securityQuestion(id: string): SecurityQuestion | undefined {
  return SECURITY_QUESTIONS.find((question) => question.id === id);
}

export type CheckStatus = "ok" | "info" | "attention" | "problem";

/** Ein gemessener Befund. „info“ ist eine Zahl ohne Bewertung. */
export interface SecurityFact {
  status: CheckStatus;
  text: string;
}

export interface SecurityCheck {
  id: string;
  label: string;
  /** Erklärung für den Tooltip. */
  info: string;
  /** Der schwerste Befund. */
  status: CheckStatus;
  facts: SecurityFact[];
  /** Nummern der Fragen, die den Rest dieses Kriteriums abdecken. */
  questions: number[];
  /** Seite der App, auf der sich das ansehen oder ändern lässt. */
  link: string | null;
}

export interface SecurityAnswer {
  question: string;
  answer: SecurityAnswerValue;
  note: string | null;
  answeredBy: string;
  answeredAt: string;
  validUntil: string;
  /** Abgelaufen: Die Frage gilt wieder als offen. */
  expired: boolean;
}

export interface SecurityOverview {
  generatedAt: string;
  /** Betreute Instanz: Die Fragen zum Betrieb beantwortet der Betreiber. */
  managed: boolean;
  checks: SecurityCheck[];
  answers: SecurityAnswer[];
}

/** Letzte Zugriffsprüfung. */
export interface AccessReviewSummary {
  reviewedBy: string;
  reviewedAt: string;
  validUntil: string;
  expired: boolean;
  people: number;
}

/** Eine Person in der Zugriffsprüfung. */
export interface AccessReviewPerson {
  userId: string;
  name: string;
  role: "admin" | "pruefer" | "mitarbeiter";
  lastLoginAt: string | null;
  /** Prüfwert über Rolle, Rechte und MCPs. */
  hash: string;
  /** Vergleich mit der letzten Prüfung, null ohne eine. */
  change: "new" | "changed" | "same" | null;
  sources: { sourceId: string; name: string; mode: AccessMode; total: number; read: number; write: number; execute: number }[];
  mcps: { name: string; template: string; status: "pending" | "active" | "disabled" }[];
}
