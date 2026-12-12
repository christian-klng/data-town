-- M1: Nutzer, Anmeldung über den IdP des Kunden, Einrichtung und Audit-Log.

-- Nutzer werden beim ersten Login aus dem IdP übernommen. Schlüssel ist (issuer, subject),
-- also die feste Kennung beim IdP, nicht die E-Mail-Adresse.
create table users (
  id uuid primary key default gen_random_uuid(),
  issuer text not null,
  subject text not null,
  email text,
  display_name text,
  role text not null default 'mitarbeiter' check (role in ('admin', 'pruefer', 'mitarbeiter')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  last_login_at timestamptz,
  unique (issuer, subject)
);

-- Anbindung an den IdP des Kunden (OIDC). Genau eine Zeile.
create table idp_config (
  singleton boolean primary key default true check (singleton),
  display_name text not null,
  issuer text not null,
  client_id text not null,
  -- Mit dem Hauptschlüssel verschlüsselt (siehe src/crypto/vault.ts).
  client_secret_enc text not null,
  scopes text not null default 'openid email profile',
  require_admin_mfa boolean not null default true,
  updated_at timestamptz not null default now()
);

-- Zustand der Ersteinrichtung. Genau eine Zeile.
create table setup_state (
  singleton boolean primary key default true check (singleton),
  completed_at timestamptz,
  code_hash text,
  code_created_at timestamptz,
  failed_attempts integer not null default 0,
  locked_until timestamptz
);
insert into setup_state default values;

-- Wer den Einrichtungscode kennt, bekommt eine kurzlebige Einrichtungssitzung.
create table setup_sessions (
  token_hash text primary key,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Laufende Anmeldungen beim IdP (state, nonce, PKCE). Nach 10 Minuten wertlos.
create table oidc_login_requests (
  id text primary key,
  state text not null,
  nonce text not null,
  code_verifier text not null,
  purpose text not null check (purpose in ('login', 'setup')),
  created_at timestamptz not null default now()
);

-- Sitzungen der Oberfläche. Im Cookie steht nur ein Zufallswert, hier nur sein Hash.
create table sessions (
  token_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  mfa boolean not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index sessions_user_id on sessions (user_id);

-- Audit-Log: Logins in die App und alle Änderungen durch Admins.
-- Nur erweiterbar: Ein Trigger verhindert Ändern und Löschen.
-- Jeder Eintrag enthält den Hash des vorherigen, Lücken und Änderungen fallen so auf.
create table audit_log (
  id bigserial primary key,
  at timestamptz not null,
  category text not null check (category in ('login', 'admin', 'system')),
  action text not null,
  actor_user_id uuid,
  actor_label text not null,
  target_type text,
  target_id text,
  details jsonb not null default '{}',
  prev_hash text not null,
  hash text not null unique
);
create index audit_log_at on audit_log (at);

create function audit_log_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_log ist nur erweiterbar: % ist nicht erlaubt', tg_op;
end;
$$;

create trigger audit_log_no_update_delete
  before update or delete on audit_log
  for each row execute function audit_log_append_only();

create trigger audit_log_no_truncate
  before truncate on audit_log
  for each statement execute function audit_log_append_only();
