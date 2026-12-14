-- M7a: Clients per Client ID Metadata Document (CIMD, MCP 2026-07-28; KONZEPT.md, Abschnitt 13).
-- Die Kennung eines CIMD-Clients ist die HTTPS-Adresse seines Dokuments. Die Zeile ist ein Zwischenspeicher des
-- Dokuments: Nach Ablauf lädt die nächste Anmeldung es neu. Selbst registrierte Clients bleiben „dcr“.
alter table oauth_clients
  add column kind text not null default 'dcr' check (kind in ('dcr', 'cimd')),
  add column metadata_fetched_at timestamptz,
  add column metadata_expires_at timestamptz;

alter table oauth_clients
  add constraint oauth_clients_cimd_shape check (
    (kind = 'dcr' and id not like 'https://%')
    or (kind = 'cimd' and id like 'https://%' and secret_hash is null and token_endpoint_auth_method = 'none'
      and metadata_expires_at is not null)
  );
