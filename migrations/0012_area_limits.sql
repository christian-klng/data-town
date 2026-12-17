-- M3a: Rechte pro Bereich (KONZEPT.md, Abschnitt 8, „Überarbeitung“).

-- Admin-Ebene pro Bereich (Ordner, Repo, Postfach …): was dort höchstens möglich ist, unterhalb der Einstellung der
-- Quelle. Ohne Zeile erbt ein Bereich vom nächsten Elternbereich mit Zeile, sonst von der Quelle.
-- max_level: none = nichts, read, draft, execute. disabled_actions: einzeln abgeschaltete Aktionen des Connectors
-- (Kennung der Aktion, z.B. "attachments.read"). Eine eigene Zeile ersetzt die geerbte vollständig.
create table area_limits (
  object_id uuid primary key references source_objects (id) on delete cascade,
  max_level text not null check (max_level in ('none', 'read', 'draft', 'execute')),
  disabled_actions text[] not null default '{}',
  set_by uuid references users (id) on delete set null,
  set_at timestamptz not null default now()
);

-- MCP-Ebene pro Bereich: {"<objectId>": "none" | "read" | "draft" | "execute"}. Leer = alles, was die Person darf.
-- Ein Eintrag gilt für den Bereich und alles darunter, bis ein Unterbereich einen eigenen hat.
alter table mcps add column object_levels jsonb not null default '{}';

-- Aktionen bei „Benutzerdefiniert“ gelten pro Quelle statt pro Quellen-Typ: "<sourceId>:<action>" statt
-- "<kind>:<action>". Bisherige Häkchen gehen auf jede Quelle dieses Typs über. Die Nextcloud-Aktion
-- „Datei in KI-Ablage schreiben“ heißt jetzt „Datei anlegen“ (files.create).
create or replace function pg_temp.per_source(actions text[]) returns text[] language sql as $$
  select coalesce(array_agg(distinct s.id::text || ':' ||
      case when s.kind = 'nextcloud' and split_part(a, ':', 2) = 'ablage.write' then 'files.create' else split_part(a, ':', 2) end
    order by s.id::text || ':' ||
      case when s.kind = 'nextcloud' and split_part(a, ':', 2) = 'ablage.write' then 'files.create' else split_part(a, ':', 2) end), '{}')
  from unnest(actions) as a join sources s on s.kind = split_part(a, ':', 1)
$$;

update mcps set custom_actions = pg_temp.per_source(custom_actions) where cardinality(custom_actions) > 0;
update mcps set pending_change = jsonb_set(pending_change, '{customActions}',
    to_jsonb(pg_temp.per_source(array(select jsonb_array_elements_text(pending_change -> 'customActions')))))
  where pending_change ? 'customActions' and jsonb_array_length(pending_change -> 'customActions') > 0;
drop function pg_temp.per_source(text[]);

-- Nextcloud: Die KI-Ablage ist kein Sonderobjekt mehr, sondern ein normaler Ordner. Kennung wie bei allen Ordnern,
-- damit Einstufung und Rechte beim nächsten Abgleich erhalten bleiben.
update source_objects o set
    kind = 'folder',
    external_id = case when o.metadata ->> 'fileId' is not null then 'fileid:' || (o.metadata ->> 'fileId')
                       else 'path:' || coalesce(o.metadata ->> 'path', o.name) end,
    metadata = o.metadata - 'writeTarget'
  from sources s
  where s.id = o.source_id and s.kind = 'nextcloud' and o.kind = 'ablage'
    and not exists (
      select 1 from source_objects x where x.source_id = o.source_id and x.external_id =
        case when o.metadata ->> 'fileId' is not null then 'fileid:' || (o.metadata ->> 'fileId')
             else 'path:' || coalesce(o.metadata ->> 'path', o.name) end);
