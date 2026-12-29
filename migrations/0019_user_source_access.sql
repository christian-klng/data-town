-- Zugriff pro Person und Quelle (KONZEPT.md, Abschnitt 8, „Zugriff pro Person und Quelle“):
-- global = wie an der Quelle eingestellt (Standard, auch ohne Zeile), custom = eigene Rechte pro Bereich
-- (user_object_grants), none = kein Zugriff.
create table user_source_access (
  user_id uuid not null references users (id) on delete cascade,
  source_id uuid not null references sources (id) on delete cascade,
  mode text not null check (mode in ('global', 'custom', 'none')),
  set_by uuid references users (id) on delete set null,
  set_at timestamptz not null default now(),
  -- Ein Admin hat den eigenen Zugriff erweitert, weil es keinen weiteren Admin gibt.
  self_granted boolean not null default false,
  primary key (user_id, source_id)
);
create index user_source_access_source on user_source_access (source_id);

-- Das Update darf niemandem mehr Zugriff geben: Wer in einer Quelle Rechte hat, behält genau diese („Angepasst“),
-- alle anderen haben dort weiter keinen Zugriff. „Wie global“ gilt erst für neue Personen und neue Quellen.
insert into user_source_access (user_id, source_id, mode)
select u.id, s.id,
  case when exists (
    select 1 from user_object_grants g join source_objects o on o.id = g.object_id
    where g.user_id = u.id and o.source_id = s.id and g.can_read
  ) then 'custom' else 'none' end
from users u cross join sources s;
