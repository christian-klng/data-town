-- M16: Quelle „Datenbank“ (PostgreSQL, MySQL, MariaDB, ClickHouse, MongoDB, Supabase; KONZEPT.md, Abschnitt 8, „Datenbank“).

alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check
  check (kind in ('github', 'imap', 'exchange', 'nextcloud', 'notion', 'miro', 'teams', 'database'));
