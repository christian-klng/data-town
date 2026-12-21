-- M12: MCP nur aus bestimmten Netzen erreichbar (KONZEPT.md, Abschnitt 9, „Nur aus bestimmten Netzen“).
-- Adressen oder Netze in CIDR-Schreibweise, z.B. 203.0.113.7 oder 203.0.113.0/24. Leer = von überall.
alter table mcps add column allowed_networks text[] not null default '{}';
