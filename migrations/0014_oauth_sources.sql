-- M10: OAuth-Quellen Notion, Miro, MS Teams (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“).

alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check check (kind in ('github', 'imap', 'nextcloud', 'notion', 'miro', 'teams'));

-- Laufende Anmeldungen beim Anbieter: vom Klick auf „Anmelden“ bis zur Rückleitung. Gespeichert wird nur der Hash
-- des state-Werts. Client-ID und Secret der eigenen OAuth-App und der PKCE-Verifier liegen verschlüsselt
-- (Tresor), bis die Quelle angelegt ist. source_id ist die künftige Quelle oder, beim Neu-Verbinden, die bestehende.
create table oauth_source_states (
  state_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  source_id uuid not null,
  kind text not null,
  source_name text not null,
  config jsonb not null default '{}',
  secrets_enc text not null,
  reconnect boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
