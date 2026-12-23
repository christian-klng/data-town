import { UserFacingError } from "../types.js";

/** Text der KI (einfaches Markdown) als Notion-Blöcke und Eigenschaften eines Eintrags im Format von Notion. */

/** Grenze von Notion pro Aufruf. */
export const MAX_WRITE_BLOCKS = 100;
/** Grenze von Notion pro Textstück und für Textstücke pro Block. */
const MAX_CHUNK = 2000;
const MAX_CHUNKS = 100;

interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  color?: string;
}
export interface WriteText {
  type: "text";
  text: { content: string; link?: { url: string } };
  annotations?: TextStyle;
}
export interface WriteBlock {
  object: "block";
  type: string;
  [key: string]: unknown;
}

function chunks(content: string, annotations?: TextStyle, url?: string): WriteText[] {
  const result: WriteText[] = [];
  for (let start = 0; start < content.length; ) {
    let end = Math.min(start + MAX_CHUNK, content.length);
    // Kein Zeichen aus zwei Hälften (z.B. Emoji) zerschneiden.
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end -= 1;
    result.push({ type: "text", text: { content: content.slice(start, end), ...(url ? { link: { url } } : {}) }, ...(annotations ? { annotations } : {}) });
    start = end;
  }
  return result;
}

function checked(texts: WriteText[]): WriteText[] {
  if (texts.length > MAX_CHUNKS) throw new UserFacingError("Ein Absatz ist zu lang für Notion. Bitte in mehrere Absätze aufteilen.");
  return texts;
}

/** Text ohne Auszeichnung. */
export const plainText = (content: string): WriteText[] => checked(chunks(content));

/** Fett, Code und Links innerhalb einer Zeile. Alles andere bleibt, wie es ist. */
function inline(content: string): WriteText[] {
  const result: WriteText[] = [];
  let last = 0;
  for (const match of content.matchAll(/\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]{1,1900})\)/g)) {
    result.push(...chunks(content.slice(last, match.index)));
    if (match[1] !== undefined) result.push(...chunks(match[1], { bold: true }));
    else if (match[2] !== undefined) result.push(...chunks(match[2], { code: true }));
    else result.push(...chunks(match[3]!, undefined, match[4]!));
    last = match.index + match[0].length;
  }
  result.push(...chunks(content.slice(last)));
  return checked(result);
}

const block = (type: string, data: Record<string, unknown>): WriteBlock => ({ object: "block", type, [type]: data });

const LANGUAGES = new Set([
  "bash", "c", "c++", "c#", "css", "diff", "docker", "go", "graphql", "html", "java", "javascript", "json", "kotlin", "markdown",
  "php", "powershell", "python", "ruby", "rust", "scss", "shell", "sql", "swift", "typescript", "xml", "yaml",
]);
const LANGUAGE_ALIASES: Record<string, string> = { js: "javascript", ts: "typescript", py: "python", sh: "shell", md: "markdown", yml: "yaml", dockerfile: "docker" };

function codeLanguage(name: string): string {
  const value = name.trim().toLowerCase();
  const language = LANGUAGE_ALIASES[value] ?? value;
  return LANGUAGES.has(language) ? language : "plain text";
}

/** Aufgabe, Liste oder nummerierte Liste. */
function listItem(line: string): WriteBlock | null {
  const todo = line.match(/^(?:[-*+]\s+)?\[([ xX])\]\s+(.+)$/);
  if (todo) return block("to_do", { rich_text: inline(todo[2]!), checked: todo[1] !== " " });
  const bullet = line.match(/^[-*+]\s+(.+)$/);
  if (bullet) return block("bulleted_list_item", { rich_text: inline(bullet[1]!) });
  const numbered = line.match(/^\d{1,9}[.)]\s+(.+)$/);
  if (numbered) return block("numbered_list_item", { rich_text: inline(numbered[1]!) });
  return null;
}

/** Eine Zeile, die für sich steht (kein Fließtext). */
function standalone(line: string): WriteBlock | null {
  const heading = line.match(/^(#{1,6})\s+(.+)$/);
  if (heading) return block(`heading_${Math.min(heading[1]!.length, 3)}`, { rich_text: inline(heading[2]!) });
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) return block("divider", {});
  return listItem(line);
}

/**
 * Überschriften, Absätze, Listen (mit einer Ebene darunter), Aufgaben, Zitate und Code. Was darüber hinausgeht (z.B.
 * Tabellen), bleibt als Text stehen.
 */
export function markdownBlocks(markdown: string): WriteBlock[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: WriteBlock[] = [];
  /** Letzter Listenpunkt der oberen Ebene, unter den eingerückte Punkte kommen. */
  let parent: WriteBlock | null = null;
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index]!;
    const line = raw.trim();
    if (!line) {
      index += 1;
      continue;
    }
    const fence = line.match(/^(`{3,})([^`]*)$/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index]!.trim().startsWith(fence[1]!) && /^`+$/.test(lines[index]!.trim()))) code.push(lines[index++]!);
      index += 1;
      blocks.push(block("code", { rich_text: plainText(code.join("\n")), language: codeLanguage(fence[2]!) }));
      parent = null;
      continue;
    }
    if (line.startsWith(">")) {
      const quote: string[] = [];
      while (index < lines.length && lines[index]!.trim().startsWith(">")) quote.push(lines[index++]!.trim().replace(/^>\s?/, ""));
      blocks.push(block("quote", { rich_text: inline(quote.join("\n")) }));
      parent = null;
      continue;
    }
    const single = standalone(line);
    if (single) {
      index += 1;
      const isItem = listItem(line) !== null && single.type !== "divider";
      if (isItem && parent && /^(\t| {2,})/.test(raw)) {
        const data = parent[parent.type] as { children?: WriteBlock[] };
        (data.children ??= []).push(single);
        continue;
      }
      blocks.push(single);
      parent = isItem ? single : null;
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length) {
      const next = lines[index]!.trim();
      if (!next || next.startsWith(">") || /^`{3,}[^`]*$/.test(next) || standalone(next)) break;
      paragraph.push(next);
      index += 1;
    }
    blocks.push(block("paragraph", { rich_text: inline(paragraph.join("\n")) }));
    parent = null;
  }
  return blocks;
}

const countBlocks = (blocks: WriteBlock[]): number =>
  blocks.reduce((sum, entry) => sum + 1 + countBlocks((entry[entry.type] as { children?: WriteBlock[] }).children ?? []), 0);

/** Text mit Fußzeile. Zu lange Texte werden abgelehnt, statt sie halb zu schreiben. */
export function contentBlocks(text: string, footer: string): WriteBlock[] {
  const blocks = [...markdownBlocks(text), block("paragraph", { rich_text: chunks(footer, { italic: true, color: "gray" }) })];
  const count = countBlocks(blocks);
  if (count > MAX_WRITE_BLOCKS) {
    throw new UserFacingError(
      `Der Text hat ${count - 1} Blöcke (Absätze, Listenpunkte …), möglich sind ${MAX_WRITE_BLOCKS - 1} pro Aufruf. Es wurde nichts geschrieben. Bitte aufteilen: erst anlegen, dann den Rest anhängen.`,
    );
  }
  return blocks;
}

// ---- Eigenschaften eines Eintrags -----------------------------------------------------------------------------------

export type PropertyInput = string | number | boolean | string[];
export interface PropertySchema {
  type: string;
  [key: string]: unknown;
}

/** Eigenschaften, die die KI setzen darf. Personen, Verknüpfungen und berechnete Felder bleiben außen vor. */
const FIELD_LABELS: Record<string, string> = {
  rich_text: "Text",
  number: "Zahl",
  date: "Datum, z.B. 2026-12-31",
  checkbox: "true oder false",
  url: "URL",
  email: "E-Mail",
  phone_number: "Telefon",
  select: "Auswahl",
  multi_select: "Mehrfachauswahl",
  status: "Status",
};

const optionNames = (schema: PropertySchema) => ((schema[schema.type] as { options?: { name: string }[] } | undefined)?.options ?? []).map((option) => option.name);

function fieldList(schema: Record<string, PropertySchema>): string {
  const fields = Object.entries(schema).filter(([, property]) => property.type in FIELD_LABELS);
  if (fields.length === 0) return "Diese Datenbank hat keine Eigenschaften, die sich setzen lassen.";
  const describe = ([name, property]: [string, PropertySchema]) => {
    const options = optionNames(property);
    return `„${name}“ (${FIELD_LABELS[property.type]}${options.length ? `: ${options.slice(0, 50).join(", ")}` : ""})`;
  };
  return `Möglich sind: ${fields.map(describe).join("; ")}.`;
}

function propertyValue(name: string, property: PropertySchema, value: PropertyInput): unknown {
  const wrong = (hint: string) => new UserFacingError(`„${name}“: ${hint}`);
  const option = (wanted: string) => {
    // Nur vorhandene Werte: Notion würde einen unbekannten sonst neu anlegen.
    const names = optionNames(property);
    const known = names.find((entry) => entry === wanted) ?? names.find((entry) => entry.toLowerCase() === wanted.trim().toLowerCase());
    if (!known) throw wrong(`Den Wert „${wanted}“ gibt es nicht. Vorhanden: ${names.slice(0, 50).join(", ") || "keine"}.`);
    return { name: known };
  };
  switch (property.type) {
    case "number": {
      const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
      if (!Number.isFinite(number)) throw wrong("Erwartet wird eine Zahl, z.B. 12.5.");
      return number;
    }
    case "checkbox":
      if (value === true || value === "true") return true;
      if (value === false || value === "false") return false;
      throw wrong("Erwartet wird true oder false.");
    case "multi_select":
      if (typeof value !== "string" && !Array.isArray(value)) throw wrong("Erwartet wird eine Liste von Werten.");
      return (Array.isArray(value) ? value : [value]).map(option);
  }
  if (typeof value !== "string" && typeof value !== "number") throw wrong("Erwartet wird ein Text.");
  const text = String(value).trim();
  switch (property.type) {
    case "rich_text":
      return plainText(text);
    case "select":
    case "status":
      return option(text);
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(text) || Number.isNaN(Date.parse(text))) {
        throw wrong("Erwartet wird ein Datum wie 2026-12-31 oder 2026-12-31T09:00:00+01:00.");
      }
      return { start: text };
    default:
      // url, email, phone_number
      if (!text || text.length > MAX_CHUNK) throw wrong("Der Wert ist leer oder zu lang.");
      return text;
  }
}

/** Titel und Eigenschaften nach dem Aufbau der Datenbank, vor dem Schreiben geprüft. */
export function entryProperties(schema: Record<string, PropertySchema>, title: string, input: Record<string, PropertyInput>): Record<string, unknown> {
  const titleName = Object.keys(schema).find((name) => schema[name]!.type === "title");
  if (!titleName) throw new Error("Die Notion-Datenbank hat keine Titel-Eigenschaft.");
  const result: Record<string, unknown> = { [titleName]: { title: plainText(title) } };
  for (const [wanted, value] of Object.entries(input)) {
    const name = Object.hasOwn(schema, wanted) ? wanted : Object.keys(schema).find((entry) => entry.toLowerCase() === wanted.trim().toLowerCase());
    if (name === titleName) throw new UserFacingError(`„${titleName}“ ist der Titel. Bitte im Feld title angeben.`);
    if (!name) throw new UserFacingError(`Die Eigenschaft „${wanted}“ gibt es nicht. ${fieldList(schema)}`);
    const property = schema[name]!;
    if (!(property.type in FIELD_LABELS)) throw new UserFacingError(`„${name}“ lässt sich über Data Town nicht setzen. ${fieldList(schema)}`);
    result[name] = { [property.type]: propertyValue(name, property, value) };
  }
  return result;
}
