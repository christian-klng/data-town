-- M5: Alarmregeln, Benachrichtigungen (E-Mail, SMS), Postausgang und Aufgabenliste (KONZEPT.md 9).

-- Benachrichtigungen: genau eine Zeile. Passwort und API-Schlüssel liegen verschlüsselt im Tresor-Format.
create table notification_settings (
  id boolean primary key default true check (id),
  smtp_host text,
  smtp_port integer check (smtp_port between 1 and 65535),
  -- tls = direkt verschlüsselt (meist 465), starttls (meist 587), none nur für lokale Testserver (nur über die Schnittstelle).
  smtp_security text check (smtp_security in ('tls', 'starttls', 'none')),
  smtp_user text,
  smtp_password_enc text,
  smtp_from_address text,
  smtp_from_name text not null default 'Data Town',
  smtp_checked_at timestamptz,
  sms_provider text check (sms_provider in ('seven')),
  sms_api_key_enc text,
  sms_sender text not null default 'DataTown' check (length(sms_sender) between 1 and 16),
  sms_checked_at timestamptz,
  -- Sammeladresse, die zusätzlich alle Alarme bekommt (z.B. it@firma.de).
  collect_address text,
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null,
  check (smtp_host is null or (smtp_port is not null and smtp_security is not null and smtp_from_address is not null))
);
insert into notification_settings default values;

-- Handynummer für Alarme, freiwillig, nur von der Person selbst eingetragen (internationales Format).
alter table users add column phone text check (phone ~ '^\+[1-9][0-9]{6,14}$');

-- Alarmregeln, global. threshold: Faktor (unusual_queries), Anzahl pro Zeitfenster (personal_queries, failed_logins).
-- minimum: Untergrenze (nur unusual_queries). actions: email, sms, task, lock.
create table alarm_rules (
  rule text primary key check (rule in ('unusual_queries', 'personal_queries', 'failed_logins', 'source_red')),
  enabled boolean not null default true,
  threshold integer check (threshold between 1 and 100000),
  minimum integer check (minimum between 1 and 100000),
  window_minutes integer not null default 60 check (window_minutes between 1 and 1440),
  actions text[] not null check (cardinality(actions) > 0 and actions <@ array['email', 'sms', 'task', 'lock']),
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null,
  check (rule <> 'source_red' or not ('lock' = any (actions)))
);
insert into alarm_rules (rule, threshold, minimum, window_minutes, actions) values
  ('unusual_queries', 5, 100, 60, array['email']),
  ('personal_queries', 100, null, 60, array['email', 'task']),
  ('failed_logins', 5, null, 15, array['email', 'lock']),
  ('source_red', null, null, 60, array['email', 'sms']);

-- Abweichung pro MCP bei den MCP-Regeln: {"unusual_queries": {"enabled": false} | {"threshold": 10, "minimum": 500}, ...}
-- Darf auch lockerer sein als global (Alarme blockieren nichts).
alter table mcps
  add column alarm_overrides jsonb not null default '{}',
  -- Automatisch durch eine Regel gesperrt: nur ein Admin schaltet wieder ein, mit Begründung.
  add column auto_disabled_rule text,
  add column auto_disabled_at timestamptz,
  add column auto_disabled_alarm_id uuid;

-- Ausgelöste Alarme und Entwarnungen. Pro Regel und Betroffenem höchstens ein Alarm in 24 Stunden.
create table alarms (
  id uuid primary key default gen_random_uuid(),
  rule text not null,
  kind text not null default 'alarm' check (kind in ('alarm', 'all_clear')),
  subject_type text not null check (subject_type in ('mcp', 'user', 'source')),
  subject_id uuid not null,
  subject_label text not null,
  triggered_at timestamptz not null default now(),
  value numeric,
  threshold numeric,
  details jsonb not null default '{}'
);
create index alarms_rule_subject on alarms (rule, subject_id, triggered_at desc);

-- Letzter Zustand einer Quelle, den die Alarmprüfung gesehen hat (für den Wechsel auf 🔴 und die Entwarnung).
alter table sources add column alarm_health text;

-- Aufgabenliste: entsteht nur durch Regeln. Pro Regel und Betroffenem höchstens eine offene Aufgabe.
create table tasks (
  id uuid primary key default gen_random_uuid(),
  alarm_id uuid references alarms (id) on delete set null,
  rule text not null,
  subject_type text not null check (subject_type in ('mcp', 'user', 'source')),
  subject_id uuid not null,
  title text not null,
  details jsonb not null default '{}',
  status text not null default 'open' check (status in ('open', 'done')),
  created_at timestamptz not null default now(),
  retriggered_at timestamptz[] not null default '{}',
  done_at timestamptz,
  done_by uuid references users (id) on delete set null,
  done_by_label text,
  done_note text,
  check (status = 'open' or (done_at is not null and done_note is not null and length(trim(done_note)) > 0))
);
create unique index tasks_open_subject on tasks (rule, subject_id) where status = 'open';
create index tasks_status on tasks (status, created_at desc);

-- Postausgang für E-Mail und SMS. Der Worker verschickt, 3 Versuche (sofort, nach 1 und nach 5 Minuten).
-- Nach dem letzten Versuch wird der Text geleert, damit keine Links oder Namen liegen bleiben.
create table outbox (
  id uuid primary key default gen_random_uuid(),
  channel text not null check (channel in ('email', 'sms')),
  purpose text not null check (purpose in ('alarm', 'all_clear', 'lock_notice', 'invite', 'test')),
  recipient text not null,
  subject text,
  body text not null,
  alarm_id uuid references alarms (id) on delete set null,
  -- Nur SMS: Scheitert sie endgültig, geht stattdessen diese E-Mail raus (Betreff steht in subject).
  fallback_email text,
  fallback_body text,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index outbox_due on outbox (next_attempt_at) where status = 'pending';
create index outbox_sms_day on outbox (created_at) where channel = 'sms';

-- Fehlgeschlagene Logins pro Konto schnell zählen.
create index audit_log_login_failed on audit_log (actor_user_id, at) where action = 'login.failed';
