-- M15: Quelle „Exchange“ (eigener Server, über EWS; KONZEPT.md, Abschnitt 8, „Exchange (eigener Server)“).

alter table sources drop constraint sources_kind_check;
alter table sources add constraint sources_kind_check
  check (kind in ('github', 'imap', 'exchange', 'nextcloud', 'notion', 'miro', 'teams'));
