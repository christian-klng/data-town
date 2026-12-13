import { CONNECTORS } from "../connectors/registry.js";
import type { ActionDefinition, Connector, SourceKind, ToolDefinition } from "../connectors/types.js";
import type { McpTemplate } from "./mcps.js";

/**
 * Effektive Rechte eines MCP. In M2 gibt es nur die globale Sperre für ⚡ und die Vorlage „Nur lesen“.
 * Die drei Ebenen (global → Mitarbeiter → MCP) und benutzerdefinierte Auswahl kommen in M3 hier dazu.
 */

/** Global: ⚡ Ausführen ist in v1 gesperrt. */
function globallyAllowed(action: ActionDefinition): boolean {
  return action.level !== "execute";
}

const TEMPLATES: Record<McpTemplate, (action: ActionDefinition) => boolean> = {
  /** 👁 ohne „Anhang lesen“. */
  read_only: (action) => action.level === "read" && !action.excludedFromReadOnly,
};

export interface AllowedTool {
  connector: Connector;
  action: ActionDefinition;
  tool: ToolDefinition;
}

/** Werkzeuge, die dem KI-Client angeboten werden. Nicht erlaubte Aktionen tauchen gar nicht erst auf. */
export function allowedTools(template: McpTemplate, sourceKinds: Iterable<SourceKind>): AllowedTool[] {
  const result: AllowedTool[] = [];
  for (const kind of new Set(sourceKinds)) {
    const connector = CONNECTORS[kind];
    for (const tool of connector.tools) {
      const action = connector.actions.find((candidate) => candidate.id === tool.actionId);
      if (!action) continue;
      if (globallyAllowed(action) && TEMPLATES[template](action)) result.push({ connector, action, tool });
    }
  }
  return result;
}
