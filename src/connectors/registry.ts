import { githubConnector } from "./github/index.js";
import type { Connector, SourceKind } from "./types.js";

/** Alle eingebauten Connectors. Neue kommen per Update dazu, nachladbare Plugins gibt es nicht. */
export const CONNECTORS: Record<SourceKind, Connector> = {
  github: githubConnector,
};

export function connectorFor(kind: SourceKind): Connector {
  return CONNECTORS[kind];
}
