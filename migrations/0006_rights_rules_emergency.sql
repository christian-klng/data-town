-- M3: Rechtemodell vollständig. ✏️ und ⚡ pro Quelle, Person und MCP, Sperrregeln und Not-Aus (KONZEPT.md 8, 9, 11).

-- Globale Ebene: Was eine Quelle hergibt. read = nur lesen (Standard), draft = lesen + Entwürfe,
-- execute = lesen + Entwürfe + Ausführen. ⚡ einschalten braucht eine zweite Person (pending_access_level).
alter table sources
  add column access_level text not null default 'read' check (access_level in ('read', 'draft', 'execute')),
  add column pending_access_level text check (pending_access_level in ('execute')),
  add column pending_access_requested_by uuid references users (id) on delete set null,
  add column pending_access_requested_at timestamptz,
  -- ⚡ ohne zweite Person eingeschaltet, weil es keine gab: sichtbar markiert.
  add column access_without_second_person boolean not null default false;

-- Mitarbeiter-Ebene: dritter Schalter ⚡. Jede Stufe setzt die vorige voraus.
alter table user_object_grants
  add column can_execute boolean not null default false,
  add constraint user_object_grants_execute_needs_write check (can_write or not can_execute);

-- MCP-Ebene: Vorlagen, Auswahl der Quellen, Abweichungen bei den Sperrregeln, wartende Änderungen.
alter table mcps drop constraint mcps_template_check;
alter table mcps
  add constraint mcps_template_check
    check (template in ('read_only', 'read_draft', 'read_draft_execute', 'custom')),
  -- Bei „Benutzerdefiniert“: Aktionen als "<kind>:<action>", z.B. "github:issues.create".
  add column custom_actions text[] not null default '{}',
  -- null = alle Quellen der Person, sonst nur diese.
  add column source_ids uuid[],
  -- Erweiterung, die auf eine zweite Person wartet: {template, customActions, sourceIds}. Bis dahin gilt die alte.
  add column pending_change jsonb,
  add column pending_change_by uuid references users (id) on delete set null,
  add column pending_change_at timestamptz,
  -- Abweichungen von den globalen Sperrregeln, nur strenger. null = global.
  add column max_records integer check (max_records between 1 and 1000),
  add column max_writes_per_hour integer check (max_writes_per_hour between 0 and 10000),
  -- {days: [1..7], start: "07:00", end: "19:00"} (1 = Montag), zusätzlich zur globalen Arbeitszeit.
  add column working_hours jsonb;

-- Globale Sperrregeln, genau eine Zeile.
create table rule_settings (
  id boolean primary key default true check (id),
  max_records integer not null default 100 check (max_records between 1 and 1000),
  max_writes_per_hour integer not null default 20 check (max_writes_per_hour between 0 and 10000),
  working_hours_enabled boolean not null default false,
  working_days integer[] not null default '{1,2,3,4,5}',
  working_start text not null default '07:00' check (working_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  working_end text not null default '19:00' check (working_end ~ '^([01][0-9]|2[0-4]):[0-5][0-9]$'),
  timezone text not null default 'Europe/Berlin',
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null
);
insert into rule_settings default values;

-- Not-Aus: global, pro Quelle, pro Mitarbeiter. Die Geschichte bleibt erhalten, aktiv ist, was nicht beendet ist.
create table emergency_stops (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('global', 'source', 'user')),
  source_id uuid references sources (id) on delete cascade,
  user_id uuid references users (id) on delete cascade,
  started_at timestamptz not null default now(),
  started_by uuid references users (id) on delete set null,
  started_by_label text not null,
  start_reason text,
  -- Beim Auslösen wurden alle Verbindungen im Geltungsbereich getrennt.
  revoked_connections integer not null default 0,
  ended_at timestamptz,
  ended_by uuid references users (id) on delete set null,
  ended_by_label text,
  end_reason text,
  check ((scope = 'global' and source_id is null and user_id is null)
      or (scope = 'source' and source_id is not null and user_id is null)
      or (scope = 'user' and user_id is not null and source_id is null)),
  check (ended_at is null or (end_reason is not null and length(trim(end_reason)) > 0))
);
-- Je Geltungsbereich höchstens ein aktiver Not-Aus.
create unique index emergency_stops_active on emergency_stops (scope, coalesce(source_id, user_id))
  where ended_at is null;
create unique index emergency_stops_active_global on emergency_stops (scope) where ended_at is null and scope = 'global';

-- Schreiblimit: Schreibvorgänge eines MCP der letzten Stunde schnell zählen.
create index audit_log_mcp_target on audit_log (target_id, at) where category = 'mcp';

-- Einrichtung per Manifest: gewählte Stufe der Quelle, damit die App gleich die passenden Rechte bekommt.
alter table github_manifest_states add column access_level text not null default 'read'
  check (access_level in ('read', 'draft'));
