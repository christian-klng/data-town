-- Wer das Wiedereinschalten eines MCP angefragt hat. Diese Person gibt es nicht selbst frei (KONZEPT.md, Abschnitt 9).
alter table mcps add column requested_by uuid references users (id) on delete set null;

-- Schon wartende Anfragen aus dem Protokoll nachtragen.
update mcps m set requested_by = (
  select u.id from audit_log a join users u on u.id = a.actor_user_id
  where a.action = 'mcp.enable_requested' and a.target_id = m.id::text
  order by a.id desc limit 1
) where m.status = 'pending';
