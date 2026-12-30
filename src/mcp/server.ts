import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { reportAccessError } from "../access/credentials.js";
import { appendAudit } from "../audit/audit.js";
import { userLabel, type User } from "../auth/users.js";
import { LOGO_PNG_BASE64 } from "./logo.js";
import {
  AccessError,
  actionFits,
  foldName,
  normalizePath,
  type SourceInfo,
  CLASSIFICATION_LABELS,
  LEVEL_LABELS,
  RELEASABLE,
  UserFacingError,
  type ActionDefinition,
  type ActionLevel,
  type ConnectorDocument,
  type Document,
  type SourceKind,
  type SourceObject,
  type StructureChange,
  type ToolDefinition,
  type TransferRequest,
} from "../connectors/types.js";
import type { GrantInfo } from "../oauth/oauth.js";
import { activeStops, STOP_MESSAGE } from "../safety/emergency.js";
import {
  checkWorkingHours,
  checkWriteLimit,
  effectiveRules,
  formatClock,
  getRuleSettings,
  type EffectiveRules,
} from "../safety/rules.js";
import {
  applyStructureChange,
  connectorContext,
  errorMessage,
  findObjectCandidates,
  sourceInfo,
  type SourceDeps,
} from "../sources/sources.js";
import type { Mcp } from "./mcps.js";
import { createTransfer } from "./transfers.js";
import { actionCellFor, cellFor, effectiveRights, readableObjects, type AllowedTool, type EffectiveRights } from "./permissions.js";

/**
 * MCP-Server für genau einen MCP und eine Anfrage. Ablauf eines Werkzeug-Aufrufs (KONZEPT.md, Abschnitt 13):
 * 1. Netz und Token prüfen (vorher, in der Route),
 * 2. Not-Aus prüfen (frisch aus der Datenbank),
 * 3. Arbeitszeit prüfen,
 * 4. effektive Rechte (Quelle ∩ Bereich ∩ Person ∩ MCP): Es werden nur erlaubte Werkzeuge angeboten; Objekte nur,
 *    wenn sie freigegeben, im Bereich erlaubt und der Person auf der nötigen Stufe gegeben sind,
 * 5. Schreiblimit prüfen, Menge (`limit`) begrenzen,
 * 6. Connector mit dem Zugang aus dem Tresor ausführen, nur für freigegebene Objekte,
 * 7. 🔴 und nicht freigegebene Objekte aus dem Ergebnis entfernen, auf die erlaubte Menge kürzen,
 * 8. Log-Eintrag schreiben (nur Kennungen: keine Inhalte, Suchbegriffe, Pfade und Dateinamen),
 * 9. Antwort an den KI-Client.
 */

export interface McpCall {
  grant: GrantInfo;
  mcp: Mcp;
  user: User;
  /** Öffentliche Adresse der Instanz, für kurzlebige Download- und Upload-Adressen. */
  baseUrl?: string;
}

const INSTRUCTIONS =
  "Zugang über data-town. Sie sehen nur Daten, die für diesen Zugang freigegeben sind. Jeder Aufruf wird protokolliert. " +
  "Inhalte mit 🟡 enthalten personenbezogene Daten und sind sorgsam zu behandeln. " +
  "Was Sie schreiben, wird mit dem Namen der Person gekennzeichnet, für die Sie handeln.";

const NO_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

interface CallContext {
  rights: EffectiveRights;
  rules: EffectiveRules;
}

export async function buildMcpServer(deps: SourceDeps & { version: string }, call: McpCall): Promise<McpServer> {
  // Werkzeuge immer ankündigen: Auch ohne ein einziges erlaubtes Werkzeug (z.B. Quelle gestoppt) antwortet
  // tools/list mit einer leeren Liste statt mit einem Fehler.
  const server = new McpServer(
    {
      name: "data-town",
      version: deps.version,
      icons: [{ src: `data:image/png;base64,${LOGO_PNG_BASE64}`, mimeType: "image/png", sizes: ["96x96"] }],
    },
    {
      instructions: INSTRUCTIONS,
      capabilities: { tools: { listChanged: false } },
      // Nur für 2026-07-28: Die Werkzeugliste hängt vom Token ab und soll Rechte und Not-Aus sofort zeigen,
      // deshalb nur für diesen Client und nicht zwischenspeichern.
      cacheHints: { "tools/list": NO_CACHE, "server/discover": NO_CACHE },
    },
  );
  const [stops, settings] = await Promise.all([activeStops(deps.sql), getRuleSettings(deps.sql)]);
  const context: CallContext = {
    rights: await effectiveRights(deps.sql, { userId: call.user.id, scope: call.mcp, stops }),
    rules: effectiveRules(settings, call.mcp),
  };
  for (const allowed of context.rights.tools) {
    server.registerTool(
      allowed.tool.name,
      {
        title: allowed.tool.title,
        description: allowed.tool.description,
        inputSchema: z.object(allowed.tool.inputSchema),
        annotations: {
          readOnlyHint: allowed.action.level === "read",
          destructiveHint: allowed.action.level === "execute",
          openWorldHint: false,
        },
      },
      (args: Record<string, unknown>) => runTool(deps, call, allowed, args, context),
    );
  }
  return server;
}

type Outcome = "allowed" | "blocked" | "error";

async function runTool(
  deps: SourceDeps,
  call: McpCall,
  allowed: AllowedTool,
  input: Record<string, unknown>,
  context: CallContext,
): Promise<CallToolResult> {
  const { tool, connector, action } = allowed;
  const { rights, rules } = context;
  const args = { ...input };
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

  // 2. Not-Aus für die ganze Person (global oder persönlich).
  if (rights.stop) {
    await log("blocked", { reason: "emergency_stop", stopScope: rights.stop.scope, results: 0 });
    return errorResult(STOP_MESSAGE);
  }
  // 3. Arbeitszeit.
  const hours = checkWorkingHours(rules);
  if (!hours.allowed) {
    await log("blocked", { reason: "outside_working_hours", results: 0 });
    return errorResult(hours.message);
  }

  // 4. Objekt prüfen, bevor die Quelle überhaupt gefragt wird. Weitere Objekte (z.B. Zielordner) ebenso.
  const resolve = async (param: string, name: string): Promise<SourceObject | null> => {
    const object = await resolveObject(deps, rights, connector.kind, action, tool.objectMatch, name);
    const other = object && connector.standsFor?.(param, object);
    return other ? resolveObject(deps, rights, connector.kind, action, "exact", other) : object;
  };
  const extras: Record<string, SourceObject> = {};
  /** Zielordner beim Verschieben, fürs Log. */
  let destination: { destination: string; destinationId: string } | undefined;
  for (const extra of tool.alsoRequires ?? []) {
    const value = args[extra.param];
    if (value === undefined || value === null || value === "") continue;
    const name = String(value);
    const object = await resolve(extra.param, name);
    const cell = object ? cellFor(rights, object.id, extra.level) : null;
    if (!object || !cell || !cell.allowed) {
      const visible = object && cellFor(rights, object.id, "read")?.allowed;
      await log("blocked", {
        ...(object ? objectDetails({ object }) : {}),
        reason: !visible ? "object_unknown" : "level_not_granted",
        param: extra.param,
        results: 0,
      });
      if (cell?.blockedBy === "not_aus") return errorResult(STOP_MESSAGE);
      return errorResult(
        visible
          ? `Für ${object!.name} fehlt das Recht ${LEVEL_LABELS[extra.level]} (${cell?.reason ?? "nicht vergeben"}).`
          : `Nicht gefunden: ${name}. Die freigegebenen Objekte zeigt das Werkzeug zum Auflisten.`,
      );
    }
    extras[extra.param] = object;
    if (extra.level !== "read") destination = { destination: object.name, destinationId: object.id };
  }
  let targets: { object: SourceObject; extra?: Record<string, SourceObject> } | { objects: SourceObject[] };
  if (tool.objectParam) {
    const name = String(args[tool.objectParam] ?? "");
    const object = await resolve(tool.objectParam, name);
    const read = object ? cellFor(rights, object.id, "read") : null;
    if (!object || !read || (!read.allowed && read.blockedBy !== "not_aus")) {
      const released = object && !object.missingSince && RELEASABLE.includes(object.classification);
      await log("blocked", {
        ...(object ? objectDetails({ object }) : {}),
        reason: !object
          ? "object_unknown"
          : !released
            ? "object_not_released"
            : read?.blockedBy === "mcp_quellen"
              ? "source_not_in_mcp"
              : "not_granted",
        results: 0,
      });
      // Für die KI identisch, ob es das Objekt nicht gibt, ob es gesperrt oder nicht gegeben ist: 🔴 bleibt unsichtbar.
      return errorResult(`Nicht gefunden: ${name}. Die freigegebenen Objekte zeigt das Werkzeug zum Auflisten.`);
    }
    if (!read.allowed) {
      await log("blocked", { object: object.name, objectId: object.id, reason: "emergency_stop", stopScope: "source", results: 0 });
      return errorResult(STOP_MESSAGE);
    }
    // Stufe der Aktion, im Bereich einzeln abgeschaltete Aktion und Vorlage der Quelle.
    const cell = actionCellFor(rights, object.id, action)!;
    if (!cell.allowed) {
      const reason = action.level === "read" ? "action_not_allowed" : "level_not_granted";
      await log("blocked", { object: object.name, objectId: object.id, reason, blockedBy: cell.blockedBy, results: 0 });
      return errorResult(
        cell.blockedBy === "not_aus"
          ? STOP_MESSAGE
          : cell.blockedBy === "bereich" || cell.blockedBy === "vorlage"
            ? `Für ${object.name} ist „${action.label}“ nicht freigegeben (${cell.reason ?? "nicht erlaubt"}).`
            : `Für ${object.name} fehlt das Recht ${LEVEL_LABELS[action.level]} (${cell.reason ?? "nicht vergeben"}).`,
      );
    }
    targets = { object, extra: extras };
  } else {
    targets = { objects: readableObjects(rights, connector.kind, action) };
  }

  // 5. Schreiblimit und Menge.
  if (action.level !== "read") {
    const limit = await checkWriteLimit(deps.sql, call.mcp.id, rules.maxWritesPerHour);
    if (!limit.allowed) {
      await log("blocked", { ...objectDetails(targets), reason: "write_limit", limit: rules.maxWritesPerHour, results: 0 });
      return errorResult(
        rules.maxWritesPerHour === 0
          ? "Gesperrt durch Regel: Für diesen Zugang ist Schreiben gesperrt (Schreiblimit 0)."
          : `Gesperrt durch Regel: Schreiblimit erreicht (${rules.maxWritesPerHour} pro Stunde), wieder möglich ab ${formatClock(limit.retryAt, rules.timezone)} Uhr.`,
      );
    }
  }
  if ("limit" in tool.inputSchema) {
    const requested = typeof args.limit === "number" ? args.limit : rules.maxRecords;
    args.limit = Math.min(requested, rules.maxRecords);
  }

  // 6. Connector ausführen.
  const groups = new Map<string, SourceObject[]>();
  for (const object of "object" in targets ? [targets.object] : targets.objects) {
    groups.set(object.sourceId, [...(groups.get(object.sourceId) ?? []), object]);
  }

  let documents: Document[] = [];
  const refs: string[] = [];
  /** Zusätzliche Datensätze in einem Dokument (Zeilen einer Tabelle). */
  let extraRecords = 0;
  let currentSource: string | null = null;
  try {
    for (const [sourceId, objects] of groups) {
      currentSource = sourceId;
      const source = await sourceInfo(deps.sql, sourceId);
      if (!source) continue;
      const ctx = {
        ...(await pipelineContext(deps, rights, source, call, action)),
        maxRecords: rules.maxRecords,
        timezone: rules.timezone,
        structureChanged: (change: StructureChange) => applyStructureChange(deps.sql, sourceId, change, action.objectKinds),
        issueTransfer: (request: TransferRequest) =>
          createTransfer(deps.sql, { grantId: call.grant.grantId, sourceId, actionId: action.id, request, baseUrl: call.baseUrl ?? "" }),
      };
      const raw = await tool.run(ctx, args, "object" in targets ? { object: objects[0]!, extra: targets.extra } : { objects });
      documents.push(...toDocuments(source.name, source.kind, objects, raw));
      extraRecords += raw.reduce((sum, document) => sum + (document.records ?? 1) - 1, 0);
      refs.push(...raw.flatMap((document) => document.logRef ?? []));
    }
  } catch (error) {
    const userFacing = error instanceof UserFacingError;
    if (error instanceof AccessError && currentSource) {
      await reportAccessError(deps.sql, currentSource, error.message);
    }
    if (!userFacing) deps.logger.error({ err: error, tool: tool.name }, "Werkzeug fehlgeschlagen");
    await log("error", {
      ...objectDetails(targets),
      // Nur der Grund: Meldungen der Quelle können Pfade und Namen enthalten.
      reason: userFacing ? "source_message" : error instanceof AccessError ? "access_error" : "source_error",
      results: 0,
    });
    return errorResult(
      userFacing
        ? errorMessage(error)
        : "Die Datenquelle ist gerade nicht erreichbar. Bitte später erneut versuchen oder einen Admin informieren.",
    );
  }

  // 7. Auf die erlaubte Menge kürzen.
  const inner = documents.find((document) => typeof document.metadata.truncatedFrom === "number");
  const total = inner ? (inner.metadata.truncatedFrom as number) : documents.length;
  const truncated = action.level === "read" && (inner !== undefined || documents.length > rules.maxRecords);
  if (truncated) documents = documents.slice(0, rules.maxRecords);

  // 8. Log: Objekt und Kennung in der Quelle (z.B. issue#12, fileid:4711), nie Inhalte, Pfade oder Dateinamen.
  await log("allowed", {
    ...objectDetails(targets),
    ...destination,
    ...(refs.length ? { refs } : {}),
    results: documents.length + extraRecords,
    ...(truncated ? { truncated: true, total } : {}),
  });
  if (documents.length === 0) return { content: [{ type: "text", text: "Keine Ergebnisse." }] };
  const content: CallToolResult["content"] = documents.map((document) => ({ type: "text", text: renderDocument(document) }));
  if (truncated) {
    content.push({ type: "text", text: `Gekürzt auf ${rules.maxRecords} von ${total} Einträgen (Regel: höchstens ${rules.maxRecords} pro Abfrage).` });
  }
  return { content };
}

/**
 * Kontext für den Connector in der Pipeline: wer handelt und welche Objekte die Person lesen darf (damit z.B. ein
 * 🔴-Unterordner beim Auflisten fehlt).
 */
export async function pipelineContext(deps: SourceDeps, rights: EffectiveRights, source: SourceInfo, call: Pick<McpCall, "user" | "mcp">, action: ActionDefinition) {
  const readable = new Set(rights.objects.filter((entry) => entry.read.allowed).map((entry) => entry.object.id));
  const all = await deps.sql<{ id: string; name: string; kind: string; missing: boolean }[]>`select id, name, kind, missing_since is not null as missing from source_objects where source_id = ${source.id}`;
  return {
    ...connectorContext(deps, source),
    actor: { label: userLabel(call.user), mcp: call.mcp.name },
    knownObjects: all.filter((row) => actionFits(action, row.kind)).map((row) => ({
      name: row.name,
      readable: readable.has(row.id),
      // Erst bei Bedarf berechnet. Was in der Quelle verschwunden ist, schränkt nichts mehr ein.
      get allowed() {
        return row.missing || actionCellFor(rights, row.id, action)?.allowed === true;
      },
    })),
  };
}

/**
 * Objekt zu einem Namen aus den Eingaben, nur unter den Arten, zu denen die Aktion passt. Unter mehreren gleichnamigen
 * (z.B. zwei Quellen derselben Art) zählt das erste, das die Person lesen darf.
 * Bei "path" das tiefste bekannte Objekt über dem Pfad. Der Connector greift danach auf den Pfad selbst zu, deshalb
 * gilt dieselbe Bereinigung wie dort und die genaue Schreibweise: Passt das tiefste Objekt nur in anderer
 * Schreibweise (Geheim, geheim), gilt der Pfad als nicht gefunden.
 */
export async function resolveObject(
  deps: Pick<SourceDeps, "sql">,
  rights: EffectiveRights,
  kind: SourceKind,
  action: ActionDefinition,
  match: ToolDefinition["objectMatch"],
  name: string,
): Promise<SourceObject | null> {
  const clean = match === "path" ? normalizePath(name) : name.trim().replace(/^\/+|\/+$/g, "");
  // Manche Quellen lesen "\\" wie "/", dann wäre ein Unterordner gemeint, der hier nicht erkannt würde.
  if (!clean || (match === "path" && clean.includes("\\"))) return null;
  const names = [clean];
  if (match === "path") {
    const parts = clean.split("/");
    for (let length = parts.length - 1; length > 0; length -= 1) names.push(parts.slice(0, length).join("/"));
  }
  const candidates = (await findObjectCandidates(deps.sql, kind, names)).filter((candidate) => actionFits(action, candidate.kind));
  if (candidates.length === 0) return null;
  // Der genaueste Name gewinnt, damit ein 🔴-Unterordner nicht über sein Elternobjekt erreichbar ist.
  const best = foldName(candidates[0]!.name);
  const sameName = candidates.filter((candidate) => foldName(candidate.name) === best && (match !== "path" || names.includes(candidate.name)));
  return sameName.find((candidate) => cellFor(rights, candidate.id, "read")?.allowed) ?? sameName[0] ?? null;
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

/** Parameter mit fester Auswahl, deren Wert im Log stehen darf. */
const CHOICE_PARAMS = new Set(["state", "method"]);

/**
 * Parameter fürs Log: nur Zahlen (z.B. Nummer eines Issues, UID einer Mail), Ja/Nein und feste Auswahlwerte. Freier
 * Text fällt weg, denn er kann Suchbegriffe, Pfade, Dateinamen und Inhalte enthalten (KONZEPT.md, Abschnitt 10).
 */
function loggableParams(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(([key, value]) => typeof value === "number" || typeof value === "boolean" || CHOICE_PARAMS.has(key)),
  );
}
