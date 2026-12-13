-- M2 (aus M3 vorgezogen): Rechte pro Person auf einzelne Objekte, die Mitarbeiter-Ebene des Rechtemodells.
-- Standardmäßig gesperrt: Ohne Zeile hier sieht kein MCP der Person das Objekt.
-- Wirksam wird ein Recht nur, wenn das Objekt auch freigegeben ist (Einstufung 🟢 ⚪ 🟡).
create table user_object_grants (
  user_id uuid not null references users (id) on delete cascade,
  object_id uuid not null references source_objects (id) on delete cascade,
  can_read boolean not null default true,
  -- ✏️ Schreiben setzt Lesen voraus. In M2 noch nicht vergebbar (kommt mit den Schreibzielen in M3).
  can_write boolean not null default false,
  granted_by uuid references users (id) on delete set null,
  granted_at timestamptz not null default now(),
  -- Ein Admin hat sich das Recht selbst gegeben, weil es keinen weiteren Admin gibt: sichtbar markiert.
  self_granted boolean not null default false,
  primary key (user_id, object_id),
  check (can_read or not can_write)
);
create index user_object_grants_object on user_object_grants (object_id);
