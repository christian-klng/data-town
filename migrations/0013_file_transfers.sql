-- M4c: Dateien über kurzlebige Adressen (KONZEPT.md, Abschnitt 8, „Dateien über kurzlebige Adressen“).
-- Die KI holt sich über den MCP eine Adresse, lädt damit eine Datei herunter oder hoch. Jede Adresse gilt für eine
-- Datei bzw. einen Zielordner, kurz (Download 5, Upload 15 Minuten) und nur einmal. Gespeichert wird nur der Hash
-- des Tokens. Beim Einlösen prüft data-town die Rechte erneut über Verbindung, Person, MCP und Aktion.
create table file_transfers (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  kind text not null check (kind in ('download', 'upload')),
  grant_id uuid not null references oauth_grants (id) on delete cascade,
  source_id uuid not null references sources (id) on delete cascade,
  -- Aktion des Connectors, die beim Einlösen erneut geprüft wird (z.B. files.download, files.create, files.edit).
  action_id text not null,
  -- Datei (Download, Ersetzen) oder Zielordner (neue Datei).
  path text not null,
  -- Nur beim Hochladen: Name der neuen Datei bzw. Versionskennung der zu ersetzenden Datei.
  file_name text,
  version text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);

create index file_transfers_expires on file_transfers (expires_at);
