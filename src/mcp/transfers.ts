import { createHash } from "node:crypto";
import { appendAudit } from "../audit/audit.js";
import { getUser, userLabel } from "../auth/users.js";
import { connectorFor } from "../connectors/registry.js";
import { AccessError, UserFacingError, MAX_TRANSFER_BYTES, type TransferRequest } from "../connectors/types.js";
import { randomToken, sha256Hex } from "../crypto/tokens.js";
import type { AnySql } from "../auth/users.js";
import { usableGrant } from "../oauth/oauth.js";
import { activeStops, STOP_MESSAGE } from "../safety/emergency.js";
import { networkAllowed, networkMessage } from "../safety/networks.js";
import { checkWorkingHours, effectiveRules, getRuleSettings } from "../safety/rules.js";
import { reportAccessError } from "../access/credentials.js";
import { errorMessage, sourceInfo, type SourceDeps } from "../sources/sources.js";
import { getMcp } from "./mcps.js";
import { actionCellFor, effectiveRights } from "./permissions.js";
import { pipelineContext, resolveObject } from "./server.js";

/**
 * Dateien über kurzlebige Adressen (KONZEPT.md, Abschnitt 8, „Dateien über kurzlebige Adressen“): Ein Werkzeug stellt
 * die Adresse aus, die KI lädt damit herunter oder hoch. Jede Adresse gilt kurz und nur einmal. Beim Einlösen prüft
 * data-town Verbindung, MCP, Person, Netz, Not-Aus, Arbeitszeit und die Aktion auf dem Pfad erneut. Erstellen steht als
 * Werkzeug-Aufruf im Log, Einlösen als eigener Eintrag mit Ordner, Kennung der Datei, Größe und Prüfsumme, nie mit Inhalt oder Dateiname.
 */

export const TRANSFER_MINUTES = { download: 5, upload: 15 } as const;
export const TRANSFER_PATH = "/dateien/";

export async function createTransfer(
  sql: AnySql,
  input: { grantId: string; sourceId: string; actionId: string; request: TransferRequest; baseUrl: string },
): Promise<{ url: string; expiresAt: Date }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + TRANSFER_MINUTES[input.request.kind] * 60_000);
  await purgeTransfers(sql);
  await sql`
    insert into file_transfers (token_hash, kind, grant_id, source_id, action_id, path, file_name, version, expires_at)
    values (${sha256Hex(token)}, ${input.request.kind}, ${input.grantId}, ${input.sourceId}, ${input.actionId},
      ${input.request.path}, ${input.request.fileName ?? null}, ${input.request.version ?? null}, ${expiresAt})`;
  return { url: `${input.baseUrl}${TRANSFER_PATH}${token}`, expiresAt };
}

/** Abgelaufene Adressen samt Dateipfad entfernen. Läuft auch im Worker, eingelöste sind da schon gelöscht. */
export async function purgeTransfers(sql: AnySql): Promise<void> {
  await sql`delete from file_transfers where expires_at < now()`;
}

interface TransferRow {
  id: string;
  kind: "download" | "upload";
  grant_id: string;
  source_id: string;
  action_id: string;
  path: string;
  file_name: string | null;
  version: string | null;
}

export class TransferError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type TransferResult =
  | { kind: "download"; bytes: Uint8Array; contentType: string; name: string }
  | { kind: "upload"; path: string; message: string };

/**
 * Löst eine Adresse ein. Sie wird dabei samt Dateipfad gelöscht, auch wenn danach eine Prüfung scheitert.
 * `body` nur beim Hochladen.
 */
export async function redeemTransfer(
  deps: SourceDeps,
  token: string,
  kind: "download" | "upload",
  clientAddress: string,
  body?: { bytes: Uint8Array; contentType: string },
): Promise<TransferResult> {
  const [row] = await deps.sql<TransferRow[]>`
    delete from file_transfers
    where token_hash = ${sha256Hex(token)} and kind = ${kind} and used_at is null and expires_at > now()
    returning id, kind, grant_id, source_id, action_id, path, file_name, version`;
  if (!row) throw new TransferError(404, "Adresse ungültig, abgelaufen oder schon benutzt. Bitte über den MCP eine neue holen.");

  // Person und MCP auch für den Log-Eintrag, wenn die Verbindung inzwischen nicht mehr gilt.
  const [owner] = await deps.sql<{ user_id: string; mcp_id: string }[]>`select user_id, mcp_id from oauth_grants where id = ${row.grant_id}`;
  const [grant, mcp, user, source] = await Promise.all([
    usableGrant(deps.sql, row.grant_id),
    owner ? getMcp(deps.sql, owner.mcp_id) : null,
    owner ? getUser(deps.sql, owner.user_id) : null,
    sourceInfo(deps.sql, row.source_id),
  ]);
  const details: Record<string, unknown> = {
    mcp: mcp?.name ?? null,
    client: grant?.clientName ?? null,
    direction: row.kind,
    action: row.action_id,
  };
  const log = async (outcome: "allowed" | "blocked" | "error", extra: Record<string, unknown>) => {
    await appendAudit(deps.sql, {
      category: "mcp",
      action: "mcp.file_transfer",
      actorUserId: user?.id ?? null,
      actorLabel: user ? userLabel(user) : "System",
      ...(mcp ? { targetType: "mcp", targetId: mcp.id } : {}),
      details: { ...details, outcome, ...extra },
    });
  };

  if (!grant || !mcp || !user || !source) {
    await log("blocked", { reason: "connection_inactive" });
    throw new TransferError(403, "Die Verbindung, der MCP oder die Person ist nicht mehr aktiv.");
  }
  if (!networkAllowed(mcp.allowedNetworks, clientAddress)) {
    await log("blocked", { reason: "network_not_allowed" });
    throw new TransferError(403, networkMessage(clientAddress));
  }
  const [stops, settings] = await Promise.all([activeStops(deps.sql), getRuleSettings(deps.sql)]);
  const rights = await effectiveRights(deps.sql, { userId: user.id, scope: mcp, stops });
  if (rights.stop) {
    await log("blocked", { reason: "emergency_stop" });
    throw new TransferError(403, STOP_MESSAGE);
  }
  const hours = checkWorkingHours(effectiveRules(settings, mcp));
  if (!hours.allowed) {
    await log("blocked", { reason: "outside_working_hours" });
    throw new TransferError(403, hours.message);
  }
  const connector = connectorFor(source.kind);
  const action = connector.actions.find((candidate) => candidate.id === row.action_id);
  const object = action ? await resolveObject(deps, rights, source.kind, action, "path", row.path) : null;
  const cell = action && object && object.sourceId === source.id ? actionCellFor(rights, object.id, action) : null;
  if (object && object.sourceId === source.id) Object.assign(details, { object: object.name, objectId: object.id, classification: object.classification });
  if (!connector.transfer || !action || !cell?.allowed) {
    await log("blocked", { reason: cell?.blockedBy === "not_aus" ? "emergency_stop" : "not_allowed", blockedBy: cell?.blockedBy ?? null });
    throw new TransferError(403, cell?.blockedBy === "not_aus" ? STOP_MESSAGE : "Dafür fehlt inzwischen das Recht.");
  }

  const ctx = await pipelineContext(deps, rights, source, { user, mcp }, action);
  const request: TransferRequest = {
    kind: row.kind,
    path: row.path,
    ...(row.file_name ? { fileName: row.file_name } : {}),
    ...(row.version ? { version: row.version } : {}),
  };
  try {
    if (row.kind === "download") {
      const file = await connector.transfer.download(ctx, request, MAX_TRANSFER_BYTES);
      await log("allowed", { ...(file.logRef ? { refs: [file.logRef] } : {}), bytes: file.bytes.byteLength, sha256: sha256(file.bytes) });
      return { kind: "download", bytes: file.bytes, contentType: file.contentType, name: file.name };
    }
    const bytes = body?.bytes ?? new Uint8Array();
    if (bytes.byteLength === 0) throw new UserFacingError("Die hochgeladene Datei ist leer.");
    const saved = await connector.transfer.upload(ctx, request, bytes, body?.contentType ?? "application/octet-stream");
    await log("allowed", { ...(saved.logRef ? { refs: [saved.logRef] } : {}), bytes: bytes.byteLength, sha256: sha256(bytes) });
    return { kind: "upload", path: saved.path, message: saved.message };
  } catch (error) {
    const userFacing = error instanceof UserFacingError;
    if (error instanceof AccessError) await reportAccessError(deps.sql, source.id, error.message);
    if (!userFacing) deps.logger.error({ err: error }, "Übertragung fehlgeschlagen");
    await log("error", {
      reason: userFacing ? "source_message" : error instanceof AccessError ? "access_error" : "source_error",
      ...(body ? { bytes: body.bytes.byteLength } : {}),
    });
    throw new TransferError(
      userFacing ? 409 : 502,
      userFacing ? errorMessage(error) : "Die Datenquelle ist gerade nicht erreichbar. Bitte später erneut versuchen.",
    );
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
