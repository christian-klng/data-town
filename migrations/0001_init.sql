-- Grunddaten der Instanz. Genau eine Zeile pro Instanz.
create table instance (
  id uuid primary key default gen_random_uuid(),
  singleton boolean not null default true unique check (singleton),
  created_at timestamptz not null default now()
);

insert into instance default values;

-- Lebenszeichen der Worker. Die Gesundheitsprüfung erkennt daran, ob der Hintergrundprozess läuft.
create table worker_heartbeat (
  worker_id text primary key,
  version text not null,
  started_at timestamptz not null,
  last_seen timestamptz not null default now()
);
