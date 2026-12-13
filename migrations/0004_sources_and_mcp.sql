-- M2: Datenquellen, Einstufung, MCPs und der eigene OAuth-Server für KI-Clients.

-- Angebundene Dienste. Zugangsdaten liegen verschlüsselt im Tresor (credentials_enc), nie im Klartext.
create table sources (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('github')),
  name text not null,
  -- Nicht geheime Einstellungen des Connectors (z.B. App-ID, Name der GitHub App).
  config jsonb not null default '{}',
  -- Mit dem Hauptschlüssel verschlüsseltes JSON (siehe src/access/credentials.ts).
  credentials_enc text,
  -- Ergebnis der letzten Gesundheitsprüfung: green, yellow, red; unknown vor der ersten Prüfung.
  health_status text not null default 'unknown' check (health_status in ('unknown', 'green', 'yellow', 'red')),
  health_checks jsonb not null default '[]',
  health_checked_at timestamptz,
  last_sync_at timestamptz,
  last_sync_error text,
  created_at timestamptz not null default now()
);

-- Teile einer Quelle (bei GitHub: Repos). Nur die Struktur, keine Inhalte.
-- Verschwundene Objekte werden markiert (missing_since), nicht gelöscht, damit alte Log-Einträge lesbar bleiben.
create table source_objects (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources (id) on delete cascade,
  external_id text not null,
  kind text not null,
  name text not null,
  metadata jsonb not null default '{}',
  -- Einstufung: unclassified = neu und gesperrt, public, internal, personal, blocked (für die KI unsichtbar).
  classification text not null default 'unclassified'
    check (classification in ('unclassified', 'public', 'internal', 'personal', 'blocked')),
  classified_at timestamptz,
  classified_by uuid references users (id) on delete set null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  missing_since timestamptz,
  unique (source_id, external_id)
);
create index source_objects_source on source_objects (source_id, lower(name));

-- Laufende Einrichtung einer GitHub App über das Manifest (state gegen untergeschobene Rückmeldungen).
create table github_manifest_states (
  state_hash text primary key,
  user_id uuid not null references users (id) on delete cascade,
  -- Kennung der künftigen Quelle, damit GitHub nach der Installation auf die richtige Seite zurückführt.
  source_id uuid not null,
  source_name text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Persönliche Zugänge für KI-Clients. Adresse: /mcp/<id>.
create table mcps (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  name text not null,
  template text not null default 'read_only' check (template in ('read_only')),
  -- pending = wartet auf Freigabe durch eine zweite Person, active, disabled.
  status text not null default 'active' check (status in ('pending', 'active', 'disabled')),
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  approved_by uuid references users (id) on delete set null,
  approved_at timestamptz,
  -- Freigabe ohne zweite Person (kein weiterer Admin, kein Prüfer): sichtbar markiert.
  approved_without_second_person boolean not null default false
);
create index mcps_user on mcps (user_id);

-- KI-Clients, die sich selbst registriert haben (RFC 7591). Der Name dient nur zur Information.
create table oauth_clients (
  id text primary key,
  secret_hash text,
  name text,
  redirect_uris jsonb not null,
  token_endpoint_auth_method text not null default 'none',
  metadata jsonb not null default '{}',
  created_at timestamptz not null default now()
);

-- Angefangene Autorisierungen: Der Client hat /oauth/authorize aufgerufen, die Person hat noch nicht zugestimmt.
create table oauth_requests (
  id_hash text primary key,
  client_id text not null references oauth_clients (id) on delete cascade,
  redirect_uri text not null,
  state text,
  code_challenge text not null,
  scope text,
  -- Ziel-MCP aus dem resource-Parameter. Fehlt er, wählt die Person den MCP aus.
  mcp_id uuid references mcps (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Verbindungen: eine Zustimmung einer Person für einen Client und genau einen MCP.
create table oauth_grants (
  id uuid primary key default gen_random_uuid(),
  client_id text not null references oauth_clients (id) on delete cascade,
  mcp_id uuid not null references mcps (id) on delete cascade,
  user_id uuid not null references users (id) on delete cascade,
  scope text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index oauth_grants_mcp on oauth_grants (mcp_id);

-- Einmal verwendbare Codes aus der Zustimmung, 10 Minuten gültig.
create table oauth_codes (
  code_hash text primary key,
  grant_id uuid not null references oauth_grants (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  expires_at timestamptz not null
);

-- Zugriffs- und Erneuerungs-Tokens. Gespeichert wird nur der Hash.
create table oauth_tokens (
  token_hash text primary key,
  grant_id uuid not null references oauth_grants (id) on delete cascade,
  kind text not null check (kind in ('access', 'refresh')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- Erneuerungs-Tokens gelten einmal. Wird ein benutztes erneut vorgelegt, endet die ganze Verbindung.
  used_at timestamptz
);
create index oauth_tokens_grant on oauth_tokens (grant_id);

-- Das Log bekommt eine eigene Kategorie für MCP-Aufrufe und -Verbindungen.
alter table audit_log drop constraint audit_log_category_check;
alter table audit_log add constraint audit_log_category_check
  check (category in ('login', 'admin', 'system', 'mcp'));
create index audit_log_category on audit_log (category, id);

-- Wer gerade synchronisiert (Worker oder Knopf „Jetzt synchronisieren“). Verhindert doppelte Läufe.
alter table sources add column sync_started_at timestamptz;
