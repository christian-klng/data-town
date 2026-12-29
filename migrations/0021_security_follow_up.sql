-- Sicherheits-Übersicht, zweiter Teil (KONZEPT.md, Abschnitt 17).

-- Erinnerung an abgelaufene Antworten: höchstens eine offene Aufgabe für die ganze Übersicht.
alter table tasks drop constraint tasks_subject_type_check;
alter table tasks add constraint tasks_subject_type_check check (subject_type in ('mcp', 'user', 'source', 'security'));

-- Zugriffsprüfung: der geprüfte Stand aller Personen mit Rechten und MCPs, als Nachweis über die Löschfrist hinaus.
create table access_reviews (
  id bigint generated always as identity primary key,
  reviewed_by uuid references users (id) on delete set null,
  reviewed_by_label text not null,
  reviewed_at timestamptz not null default now(),
  valid_until timestamptz not null,
  people jsonb not null
);

-- Letzter Wechsel des Hauptschlüssels, bisher nur im Protokoll und damit an dessen Löschfrist gebunden.
alter table instance add column master_key_changed_at timestamptz;
update instance set master_key_changed_at = (select max(at) from audit_log where action = 'system.master_key_changed');

-- Zuständige Person pro Quelle.
alter table sources add column responsible_user_id uuid references users (id) on delete set null;
