-- Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17): Antworten aus dem Quiz. Jede Antwort ist eine neue Zeile, es gilt
-- die neueste pro Frage. Sie bleiben über die Löschfrist des Protokolls hinaus erhalten.
create table security_answers (
  id bigint generated always as identity primary key,
  -- Kennung aus src/shared/security.ts, z.B. „master-key“.
  question text not null,
  answer text not null check (answer in ('yes', 'partly', 'no')),
  note text,
  answered_by uuid references users (id) on delete set null,
  answered_by_label text not null,
  answered_at timestamptz not null default now(),
  valid_until timestamptz not null
);
create index security_answers_question on security_answers (question, id desc);
