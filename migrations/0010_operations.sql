-- M7 Betrieb (KONZEPT.md, Abschnitt 12). Die Nummer 0009 ist für M6 reserviert.

-- Ergebnis der täglichen Abfrage „Update verfügbar“. Genau eine Zeile.
create table update_check (
  id boolean primary key default true check (id),
  checked_at timestamptz,
  latest_version text,
  release_url text,
  error text
);
insert into update_check default values;

-- Eingespielte Backups (DATA_TOWN_RESTORE). Legt auch die Wiederherstellung selbst an, falls das Backup älter ist
-- als diese Migration, deshalb „if not exists“.
create table if not exists restore_history (
  id bigserial primary key,
  file text not null,
  checksum text not null,
  schema_version integer not null,
  safety_backup text,
  restored_at timestamptz not null default now()
);
