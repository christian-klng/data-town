-- M1, Umstellung: eigene Konten in der App statt Login über einen externen IdP.
-- Admins legen Nutzer an und geben einen Einladungslink weiter; das Passwort setzt die Person selbst.
-- Zweiter Faktor über eine Authenticator-App (TOTP), für Admins Pflicht.

drop table oidc_login_requests;
drop table idp_config;

-- Konten ohne E-Mail stammen aus dem IdP-Login und lassen sich nicht mehr anmelden.
-- Das Audit-Log behält seine Einträge (es verweist nicht per Fremdschlüssel auf Nutzer).
delete from users where email is null or email = '';

alter table users drop constraint users_issuer_subject_key;
alter table users drop column issuer, drop column subject;

alter table users
  alter column email set not null,
  -- scrypt-Hash, Format siehe src/auth/passwords.ts. Leer = Einladung noch offen oder zurückgesetzt.
  add column password_hash text,
  add column password_changed_at timestamptz,
  -- TOTP-Schlüssel, mit dem Hauptschlüssel verschlüsselt. "pending" = Einrichtung begonnen, noch nicht bestätigt.
  add column totp_secret_enc text,
  add column totp_pending_enc text,
  add column totp_enabled_at timestamptz,
  -- Zuletzt verwendeter TOTP-Zeitschritt: Ein Code gilt nur einmal.
  add column totp_last_step bigint,
  -- Sperre nach zu vielen Fehlversuchen (Passwort oder zweiter Faktor).
  add column failed_logins integer not null default 0,
  add column locked_until timestamptz;

create unique index users_email on users (lower(email));

-- Einladungs- und Rücksetz-Links. In der Datenbank steht nur der Hash des Tokens.
create table user_links (
  token_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  purpose text not null check (purpose in ('invite', 'reset')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index user_links_user_id on user_links (user_id);

-- Wiederherstellungscodes für den zweiten Faktor. Jeder Code gilt einmal.
create table recovery_codes (
  user_id uuid not null references users (id) on delete cascade,
  code_hash text not null,
  primary key (user_id, code_hash)
);

-- Zwischenschritt nach richtigem Passwort: zweiten Faktor eingeben oder (bei Admins) erst einrichten.
create table login_challenges (
  token_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  purpose text not null check (purpose in ('totp', 'totp_setup')),
  -- Gehört zur Ersteinrichtung: Nach dem zweiten Faktor ist die Einrichtung abgeschlossen.
  setup boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Bisherige Einrichtungen liefen über einen IdP. Ohne eigenes Passwort kann sich niemand anmelden,
-- deshalb beginnt die Einrichtung neu. Der erste Admin darf eine vorhandene E-Mail-Adresse übernehmen.
update setup_state set completed_at = null, code_hash = null, failed_attempts = 0, locked_until = null;
delete from sessions;
