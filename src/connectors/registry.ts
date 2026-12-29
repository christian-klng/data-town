import { databaseConnector } from "./database/index.js";
import { exchangeConnector } from "./exchange/index.js";
import { githubConnector } from "./github/index.js";
import { imapConnector } from "./imap/index.js";
import { miroConnector } from "./miro/index.js";
import { nextcloudConnector } from "./nextcloud/index.js";
import { notionConnector } from "./notion/index.js";
import { teamsConnector } from "./teams/index.js";
import type { Connector, SourceKind } from "./types.js";

/** Alle eingebauten Connectors. Neue kommen per Update dazu, nachladbare Plugins gibt es nicht. */
export const CONNECTORS: Record<SourceKind, Connector> = {
  github: githubConnector,
  imap: imapConnector,
  exchange: exchangeConnector,
  nextcloud: nextcloudConnector,
  notion: notionConnector,
  miro: miroConnector,
  teams: teamsConnector,
  database: databaseConnector,
};

export function connectorFor(kind: SourceKind): Connector {
  return CONNECTORS[kind];
}
