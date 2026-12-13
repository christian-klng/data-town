-- M4: Mail (IMAP) und Nextcloud. Objekte als Baum mit Vererbung, persönliche Postfächer, Kontozuordnung
-- (KONZEPT.md 5, 7, 8).

alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check check (kind in ('github', 'imap', 'nextcloud'));

-- Objekte kennen ihr Elternobjekt (Postfach → Ordner, Nextcloud-Ordner → Unterordner).
-- classification bleibt die wirksame Stufe, damit alle Abfragen sie direkt lesen. classification_inherited sagt,
-- ob sie vom Elternobjekt kommt (dann rechnet die App sie bei jeder Änderung oben neu) oder selbst gesetzt ist.
-- owner_user_id: Das Objekt gehört einer Person (persönliches Postfach und seine Ordner). Rechte darauf kann nur
-- sie bekommen. Wird die Person gelöscht, verschwindet ihr Postfach aus data-town (nie an jemand anderen).
alter table source_objects
  add column parent_id uuid references source_objects (id) on delete cascade,
  add column classification_inherited boolean not null default false,
  add column owner_user_id uuid references users (id) on delete cascade,
  add check (parent_id is null or parent_id <> id),
  add check (parent_id is not null or not classification_inherited);
create index source_objects_parent on source_objects (parent_id);
create index source_objects_owner on source_objects (owner_user_id) where owner_user_id is not null;

-- Rechte auf einen Ordner gelten für alles darunter. Eine Ausnahme weiter unten ist eine eigene Zeile,
-- auch „kein Recht“ (alle Schalter aus) unter einem Ordner mit Recht.
-- Die bestehende Bedingung (can_read or not can_write) erlaubt das schon.

-- Kontozuordnung: welches Konto eine Person in einer Quelle hat (in M4: das Postfach bei Mail).
-- user_id null = gemeinsames Postfach (info@, rechnung@), das der Admin anlegt.
create table source_accounts (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources (id) on delete cascade,
  user_id uuid references users (id) on delete cascade,
  login text not null check (length(trim(login)) > 0),
  -- auto = über die E-Mail-Adresse gefunden, manual = vom Admin gesetzt.
  origin text not null check (origin in ('auto', 'manual')),
  -- active = in Gebrauch; removed = vom Admin entfernt, wird nicht automatisch neu zugeordnet.
  state text not null default 'active' check (state in ('active', 'removed')),
  -- Zugangsart C: App-Passwort der Person bzw. Passwort des gemeinsamen Postfachs, verschlüsselt im Tresor.
  secret_enc text,
  secret_set_at timestamptz,
  -- Ergebnis der letzten Anmeldung: ok, invalid (Passwort falsch), missing (kein Passwort), unknown.
  check_status text not null default 'unknown' check (check_status in ('unknown', 'ok', 'invalid', 'missing')),
  check_message text,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references users (id) on delete set null,
  updated_at timestamptz not null default now()
);
create unique index source_accounts_login on source_accounts (source_id, lower(login)) where state = 'active';
create unique index source_accounts_user on source_accounts (source_id, user_id) where user_id is not null;
