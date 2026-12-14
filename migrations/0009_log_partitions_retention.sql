-- M6: Log in Monatsabschnitten, Löschfrist (KONZEPT.md, Abschnitt 10, „Löschfrist im Detail“, und Abschnitt 13).
--
-- Das Log wird als nach Monaten partitionierte Tabelle neu aufgebaut. Monatsgrenzen in UTC.
-- Einzelne Einträge lassen sich weiterhin weder ändern noch löschen (Trigger). Ganze Monate entfernt nur
-- audit_log_drop_month(), nachdem die Frist abgelaufen ist und der Vermerk mit dem letzten Prüfwert im Log steht.

-- 1. Bestehendes Log beiseitelegen. Die Nummernfolge bleibt erhalten, die Prüfkette läuft unverändert weiter.
alter sequence audit_log_id_seq owned by none;
alter table audit_log rename to audit_log_before_m6;

create table audit_log (
  id bigint not null default nextval('audit_log_id_seq'),
  at timestamptz not null,
  category text not null check (category in ('login', 'admin', 'system', 'mcp')),
  action text not null,
  actor_user_id uuid,
  actor_label text not null,
  target_type text,
  target_id text,
  details jsonb not null default '{}',
  prev_hash text not null,
  hash text not null,
  -- Bei Partitionen muss der Schlüssel die Spalte der Aufteilung enthalten. Doppelte Prüfwerte deckt die Prüfkette auf.
  primary key (id, at)
) partition by range (at);
alter sequence audit_log_id_seq owned by audit_log.id;

-- Ändern und Löschen einzelner Einträge bleibt verboten (gilt für alle Abschnitte).
create trigger audit_log_no_update_delete
  before update or delete on audit_log
  for each row execute function audit_log_append_only();
create trigger audit_log_no_truncate
  before truncate on audit_log
  for each statement execute function audit_log_append_only();

-- 2. Abschnitt für den Monat (UTC) eines Zeitpunkts anlegen, falls er fehlt. Name: audit_log_2026_12.
create function audit_log_ensure_month(ts timestamptz) returns boolean
language plpgsql as $$
declare
  local_ts timestamp := ts at time zone 'UTC';
  y integer := extract(year from local_ts)::integer;
  m integer := extract(month from local_ts)::integer;
  ny integer := case when m = 12 then y + 1 else y end;
  nm integer := case when m = 12 then 1 else m + 1 end;
  part text := format('audit_log_%s_%s', y, lpad(m::text, 2, '0'));
begin
  if to_regclass(part) is not null then
    return false;
  end if;
  execute format('create table %I partition of audit_log for values from (%L) to (%L)',
    part, make_timestamptz(y, m, 1, 0, 0, 0, 'UTC'), make_timestamptz(ny, nm, 1, 0, 0, 0, 'UTC'));
  -- TRUNCATE auf einen einzelnen Abschnitt ebenfalls verbieten.
  execute format('create trigger audit_log_no_truncate before truncate on %I for each statement execute function audit_log_append_only()', part);
  return true;
end;
$$;

-- 3. Löschfrist: eine Zeile. Änderungen schlägt ein Admin vor, ein Prüfer stimmt zu (ohne Prüfer: markiert).
create table audit_retention (
  id boolean primary key default true check (id),
  days integer not null default 90 check (days between 31 and 730),
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id) on delete set null,
  updated_by_label text,
  approved_by_label text,
  -- Zuletzt ohne Prüfer geändert: sichtbar markiert.
  without_reviewer boolean not null default false,
  pending_days integer check (pending_days between 31 and 730),
  pending_by uuid references users (id) on delete set null,
  pending_by_label text,
  pending_at timestamptz,
  pending_reason text,
  last_run_at timestamptz
);
insert into audit_retention default values;

-- 4. Einen ganzen Monat entfernen. Prüft die Frist und dass der Vermerk zu diesem Monat gerade geschrieben wurde.
create function audit_log_drop_month(month text) returns void
language plpgsql as $$
declare
  y integer;
  m integer;
  month_end timestamptz;
  retention integer;
  part text;
begin
  if month !~ '^[0-9]{4}-[0-9]{2}$' then
    raise exception 'Ungültiger Monat: %', month;
  end if;
  y := split_part(month, '-', 1)::integer;
  m := split_part(month, '-', 2)::integer;
  month_end := make_timestamptz(case when m = 12 then y + 1 else y end, case when m = 12 then 1 else m + 1 end, 1, 0, 0, 0, 'UTC');
  select days into retention from audit_retention;
  if month_end + make_interval(days => retention) > now() then
    raise exception 'Löschfrist für % ist noch nicht abgelaufen', month;
  end if;
  if not exists (
    select 1 from audit_log
    where action = 'audit.month_deleted' and details ->> 'month' = month and at > now() - interval '1 hour'
  ) then
    raise exception 'Vermerk für % fehlt', month;
  end if;
  part := format('audit_log_%s_%s', y, lpad(m::text, 2, '0'));
  execute format('drop table %I', part);
end;
$$;

-- 5. Bestehende Einträge übernehmen: Abschnitte für alle vorhandenen Monate, dazu dieser und die nächsten zwei.
do $$
declare
  month_start timestamptz;
begin
  for month_start in
    select distinct date_trunc('month', at at time zone 'UTC') at time zone 'UTC' from audit_log_before_m6
  loop
    perform audit_log_ensure_month(month_start);
  end loop;
  perform audit_log_ensure_month(now());
  perform audit_log_ensure_month(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' + interval '40 days');
  perform audit_log_ensure_month(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' + interval '70 days');
end;
$$;

insert into audit_log (id, at, category, action, actor_user_id, actor_label, target_type, target_id, details, prev_hash, hash)
  select id, at, category, action, actor_user_id, actor_label, target_type, target_id, details, prev_hash, hash
  from audit_log_before_m6;

-- Die alte Tabelle hat Trigger gegen Ändern und Löschen; DROP TABLE ist davon nicht betroffen.
drop table audit_log_before_m6;

-- 6. Indizes wie bisher, dazu zwei für „Mein Protokoll“.
create index audit_log_at on audit_log (at);
create index audit_log_category on audit_log (category, id);
create index audit_log_mcp_target on audit_log (target_id, at) where category = 'mcp';
create index audit_log_login_failed on audit_log (actor_user_id, at) where action = 'login.failed';
create index audit_log_actor on audit_log (actor_user_id, id);
create index audit_log_target on audit_log (target_type, target_id, id);
create index audit_log_action on audit_log (action, id);

-- 7. Postausgang: Mails an Prüfer (wartet auf Freigabe, Freigabe ohne zweite Person).
alter table outbox drop constraint outbox_purpose_check;
alter table outbox add constraint outbox_purpose_check
  check (purpose in ('alarm', 'all_clear', 'lock_notice', 'invite', 'test', 'reviewer'));
