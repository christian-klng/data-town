import { Readable } from "node:stream";
import type { AnySql } from "../auth/users.js";
import { actionLabel, CATEGORY_LABELS, describeAudit, outcomeText } from "../shared/audit-text.js";
import { iterateAudit, type AuditEntry, type AuditFilter } from "./audit.js";

/**
 * Export des Protokolls (KONZEPT.md, Abschnitt 10, „Export“):
 * - CSV zum Lesen in Excel: Semikolon, UTF-8 mit BOM, lesbare Texte wie in der App.
 * - JSON mit Prüfwerten, damit sich die Prüfkette außerhalb der App nachrechnen lässt.
 * Gestreamt, ohne feste Obergrenze. Exportiert wird bis zum Eintrag `untilId` (der Vermerk des Exports kommt danach).
 */

export type ExportFormat = "csv" | "json";

const CSV_HEADER = (timezone: string) => [`Zeit (${timezone})`, "Art", "Person", "MCP", "Vorgang", "Objekt", "Ergebnis bzw. Grund", "Details"];

/** Ein Feld für CSV: in Anführungszeichen, wenn nötig. Formeln werden entschärft (CSV-Injection). */
export function csvField(value: string): string {
  let text = value;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRow(fields: string[]): string {
  return `${fields.map(csvField).join(";")}\r\n`;
}

/** Ortszeit der Instanz für die Tabelle; die Zeitzone steht in der Spaltenüberschrift. */
function formatTime(iso: string, timezone: string): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("de-DE", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
  return parts;
}

export function entryToCsvFields(entry: AuditEntry, timezone: string): string[] {
  const d = entry.details;
  const object = typeof d.object === "string" ? d.object : typeof d.source === "string" ? d.source : "";
  return [
    formatTime(entry.at, timezone),
    CATEGORY_LABELS[entry.category],
    entry.actorLabel,
    typeof d.mcp === "string" ? d.mcp : "",
    actionLabel(entry.action),
    object,
    outcomeText(entry),
    // MCP-Aufrufe: mit Kennungen, Zahlen aus den Parametern und Anzahl der Ergebnisse (nie Inhalte oder Suchbegriffe).
    [
      describeAudit(entry),
      d.params && typeof d.params === "object" && Object.keys(d.params).length ? `Parameter ${JSON.stringify(d.params)}` : "",
      entry.action === "mcp.tool_call" && typeof d.results === "number" ? `${d.results} ${d.results === 1 ? "Ergebnis" : "Ergebnisse"}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
  ];
}

export interface ExportMeta {
  scope: "all" | "own";
  exportedAt: string;
  exportedBy: string;
  filter: Record<string, string>;
  entries: number;
  timezone: string;
}

/** Stream mit dem ganzen Export. */
export function exportStream(sql: AnySql, filter: AuditFilter & { untilId: number }, format: ExportFormat, meta: ExportMeta): Readable {
  const { untilId, ...rest } = filter;
  async function* generate(): AsyncGenerator<string> {
    if (format === "csv") {
      yield "\uFEFF";
      yield csvRow(CSV_HEADER(meta.timezone));
      for await (const entry of iterateAudit(sql, rest)) {
        if (entry.id > untilId) break;
        yield csvRow(entryToCsvFields(entry, meta.timezone));
      }
      return;
    }
    const head = {
      exportedAt: meta.exportedAt,
      exportedBy: meta.exportedBy,
      scope: meta.scope,
      filter: meta.filter,
      entries: meta.entries,
      hashAlgorithm:
        "hash = sha256(prevHash + \"\\n\" + JSON mit sortierten Schlüsseln aus at, category, action, actorUserId, actorLabel, targetType, targetId, details). Der erste Eintrag schließt an 64 Nullen an oder an lastHash aus dem neuesten Vermerk „audit.month_deleted“.",
    };
    yield `${JSON.stringify(head).slice(0, -1)},"log":[\n`;
    let first = true;
    for await (const entry of iterateAudit(sql, rest)) {
      if (entry.id > untilId) break;
      const record = {
        id: entry.id,
        at: entry.at,
        category: entry.category,
        action: entry.action,
        actorUserId: entry.actorUserId,
        actorLabel: entry.actorLabel,
        targetType: entry.targetType,
        targetId: entry.targetId,
        details: entry.details,
        prevHash: entry.prevHash,
        hash: entry.hash,
      };
      yield `${first ? "" : ",\n"}${JSON.stringify(record)}`;
      first = false;
    }
    yield "\n]}\n";
  }
  return Readable.from(generate());
}
