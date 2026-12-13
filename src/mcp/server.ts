import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { reportAccessError } from "../access/credentials.js";
import { appendAudit } from "../audit/audit.js";
import { userLabel, type User } from "../auth/users.js";
import {
  AccessError,
  CLASSIFICATION_LABELS,
  RELEASABLE,
  UserFacingError,
  type ConnectorDocument,
  type Document,
  type SourceKind,
  type SourceObject,
} from "../connectors/types.js";
import type { GrantInfo } from "../oauth/oauth.js";
import {
  connectorContext,
  errorMessage,
  findObjectByName,
  sourceInfo,
  type SourceDeps,
} from "../sources/sources.js";
import { hasReadGrant, visibleObjects } from "./grants.js";
import type { Mcp } from "./mcps.js";
import { allowedTools, type AllowedTool } from "./permissions.js";

/**
 * MCP-Server für genau einen MCP und eine Anfrage. Ablauf eines Werkzeug-Aufrufs (KONZEPT.md, Abschnitt 13):
 * 1. Token prüfen (vorher, in der Route),
 * 2. effektive Rechte: Es werden nur erlaubte Werkzeuge angeboten; Objekte nur, wenn sie freigegeben (Einstufung)
 *    und der Person gegeben sind (Mitarbeiter-Ebene, standardmäßig gesperrt),
 * 3. Sperrregeln (ab M3),
 * 4. Connector mit dem Zugang aus dem Tresor ausführen, nur für freigegebene Objekte,
 * 5. 🔴 und nicht freigegebene Objekte aus dem Ergebnis entfernen,
 * 6. Log-Eintrag schreiben (ohne Inhalte),
 * 7. Antwort an den KI-Client.
 */

export interface McpCall {
  grant: GrantInfo;
  mcp: Mcp;
  user: User;
}

const INSTRUCTIONS =
  "Zugang über data-town. Sie sehen nur Daten, die für diesen Zugang freigegeben sind. Jeder Aufruf wird protokolliert. " +
  "Inhalte mit 🟡 enthalten personenbezogene Daten und sind sorgsam zu behandeln.";

export async function buildMcpServer(deps: SourceDeps & { version: string }, call: McpCall): Promise<McpServer> {
  const server = new McpServer({ name: "data-town", version: deps.version }, { instructions: INSTRUCTIONS });
  const kinds = await deps.sql<{ kind: SourceKind }[]>`select distinct kind from sources`;
  for (const allowed of allowedTools(call.mcp.template, kinds.map((row) => row.kind))) {
    server.registerTool(
      allowed.tool.name,
      {
        title: allowed.tool.title,
        description: allowed.tool.description,
        inputSchema: allowed.tool.inputSchema,
        annotations: { readOnlyHint: allowed.action.level === "read", openWorldHint: false },
      },
      (args: Record<string, unknown>) => runTool(deps, call, allowed, args),
    );
  }
  return server;
}

type Outcome = "allowed" | "blocked" | "error";

async function runTool(
  deps: SourceDeps,
  call: McpCall,
  allowed: AllowedTool,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const { tool, connector, action } = allowed;
  const log = async (outcome: Outcome, extra: Record<string, unknown>) => {
    await appendAudit(deps.sql, {
      category: "mcp",
      action: "mcp.tool_call",
      actorUserId: call.user.id,
      actorLabel: userLabel(call.user),
      targetType: "mcp",
      targetId: call.mcp.id,
      details: {
        mcp: call.mcp.name,
        client: call.grant.clientName,
        tool: tool.name,
        action: action.id,
        level: action.level,
        params: loggableParams(args),
        outcome,
        ...extra,
      },
    });
  };

  // Objekt prüfen, bevor die Quelle überhaupt gefragt wird.
  let targets: { object: SourceObject } | { objects: SourceObject[] };
  if (tool.objectParam) {
    const name = String(args[tool.objectParam] ?? "");
    const object = await findObjectByName(deps.sql, connector.kind, name);
    const released = object && !object.missingSince && RELEASABLE.includes(object.classification);
    const granted = released && (await hasReadGrant(deps.sql, call.user.id, object.id));
    if (!object || !released || !granted) {
      await log("blocked", {
        object: name,
        ...(object ? { objectId: object.id, classification: object.classification } : {}),
        reason: !object ? "object_unknown" : !released ? "object_not_released" : "not_granted",
        results: 0,
      });
      // Für die KI identisch, ob es das Objekt nicht gibt, ob es gesperrt oder nicht gegeben ist: 🔴 bleibt unsichtbar.
      return errorResult(`Nicht gefunden: ${name}. Die freigegebenen Objekte zeigt das Werkzeug zum Auflisten.`);
    }
    targets = { object };
  } else {
    targets = { objects: await visibleObjects(deps.sql, connector.kind, call.user.id) };
  }

  const groups = new Map<string, SourceObject[]>();
  for (const object of "object" in targets ? [targets.object] : targets.objects) {
    groups.set(object.sourceId, [...(groups.get(object.sourceId) ?? []), object]);
  }

  const documents: Document[] = [];
  let currentSource: string | null = null;
  try {
    for (const [sourceId, objects] of groups) {
      currentSource = sourceId;
      const source = await sourceInfo(deps.sql, sourceId);
      if (!source) continue;
      const ctx = connectorContext(deps, source);
      const raw = await tool.run(ctx, args, "object" in targets ? { object: objects[0]! } : { objects });
      documents.push(...toDocuments(source.name, source.kind, objects, raw));
    }
  } catch (error) {
    const userFacing = error instanceof UserFacingError;
    if (error instanceof AccessError && currentSource) {
      await reportAccessError(deps.sql, currentSource, error.message);
    }
    if (!userFacing) deps.logger.error({ err: error, tool: tool.name }, "Werkzeug fehlgeschlagen");
    await log("error", {
      ...objectDetails(targets),
      reason: userFacing ? "source_message" : error instanceof AccessError ? "access_error" : "source_error",
      message: errorMessage(error).slice(0, 300),
      results: 0,
    });
    return errorResult(
      userFacing
        ? errorMessage(error)
        : "Die Datenquelle ist gerade nicht erreichbar. Bitte später erneut versuchen oder einen Admin informieren.",
    );
  }

  await log("allowed", { ...objectDetails(targets), results: documents.length });
  if (documents.length === 0) return { content: [{ type: "text", text: "Keine Ergebnisse." }] };
  return { content: documents.map((document) => ({ type: "text", text: renderDocument(document) })) };
}

/** Schritt 5: Nur Dokumente aus freigegebenen Objekten, ergänzt um Quelle, Objekt und Einstufung. */
function toDocuments(sourceName: string, kind: SourceKind, objects: SourceObject[], raw: ConnectorDocument[]): Document[] {
  const byExternalId = new Map(objects.map((object) => [object.externalId, object]));
  const documents: Document[] = [];
  for (const item of raw) {
    const object = item.objectExternalId ? byExternalId.get(item.objectExternalId) : objects.length === 1 ? objects[0] : undefined;
    if (!object || !RELEASABLE.includes(object.classification) || object.missingSince) continue;
    documents.push({
      text: item.text,
      metadata: {
        source: sourceName,
        sourceKind: kind,
        object: object.name,
        classification: object.classification,
        id: item.id,
        title: item.title,
        ...(item.url ? { url: item.url } : {}),
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        ...(item.extra ?? {}),
      },
    });
  }
  return documents;
}

export function renderDocument(document: Document): string {
  const meta = document.metadata;
  const lines = [
    `[${meta.source} · ${meta.object} · ${CLASSIFICATION_LABELS[meta.classification]} · ${meta.id}]`,
    `Titel: ${meta.title}`,
  ];
  if (meta.url) lines.push(`URL: ${meta.url}`);
  if (meta.updatedAt) lines.push(`Aktualisiert: ${meta.updatedAt}`);
  if (meta.classification === "personal") {
    lines.push("Hinweis: Enthält personenbezogene Daten. Bitte sorgsam behandeln und nicht weitergeben.");
  }
  return `${lines.join("\n")}\n\n${document.text}`;
}

function objectDetails(targets: { object: SourceObject } | { objects: SourceObject[] }): Record<string, unknown> {
  if ("object" in targets) {
    return { object: targets.object.name, objectId: targets.object.id, classification: targets.object.classification };
  }
  return { objects: targets.objects.length };
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Parameter fürs Log: kurz, ohne verschachtelte Inhalte. */
function loggableParams(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      typeof value === "string" ? value.slice(0, 200) : typeof value === "number" || typeof value === "boolean" ? value : null,
    ]),
  );
}
