-- Persönliche Postfächer sind Objekte wie alle anderen (KONZEPT.md, Abschnitt 8, „Grundregel Postfächer“): erst
-- einstufen, dann an beliebige Personen vergeben. Bisher bekamen sie beim Anlegen automatisch 🟡. Was niemand selbst
-- eingestuft hat (classified_at leer), geht zurück auf ⬜, samt allem, was davon erbt. Rechte bleiben und ruhen.
-- owner_user_id bleibt: Es sagt, wessen Postfach es ist (Anzeige, Alarmregel, Löschen der Person), nicht mehr, wer Rechte bekommt.
with recursive reset as (
  select id from source_objects
  where owner_user_id is not null and parent_id is null and classification = 'personal' and classified_at is null
  union all
  select c.id from reset r join source_objects c on c.parent_id = r.id
  where c.classification_inherited
)
update source_objects set classification = 'unclassified' where id in (select id from reset);
