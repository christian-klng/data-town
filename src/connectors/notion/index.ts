import { z } from "zod";
import { bearerJson, nameSegment, TOKEN_CHECK, uniqueName } from "../http.js";
import {
  AccessError,
  attributionFooter,
  isHidden,
  UserFacingError,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type DiscoveredObject,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { contentBlocks, entryProperties, plainText, type PropertyInput, type PropertySchema } from "./write.js";

/**
 * Notion-Connector (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“), Zugangsmuster B: eine öffentliche Integration des
 * Kunden, einmal per OAuth angemeldet. Sie sieht nur die Seiten, die beim Anmelden mit ihr geteilt wurden (zweites
 * Schloss). Was die KI davon lesen darf, regelt die Einstufung in data-town.
 *
 * Objekte: geteilte Seiten und Datenbanken als Baum (Name = Pfad der Titel). Einträge einer Datenbank gehören zur
 * Datenbank. Seiten in einem Block (z.B. Spalten) stehen oben im Baum, neue Objekte sind ohnehin ⬜.
 * Stufen (KONZEPT.md, Abschnitt 8, „✏️ bei Notion“):
 * - 👁 Seiten auflisten, suchen, Seite oder Datenbank lesen, Eintrag lesen,
 * - ✏️ Unterseite anlegen, Text anhängen, Eintrag anlegen: nur Neues, mit Fußzeile, für wen es erstellt wurde.
 *   Vorhandenes ändern kann data-town nicht, dafür fehlt der Integration schon bei Notion das Recht.
 */

const API = "https://api.notion.com/v1";
/** Feste API-Version: Datenbanken mit genau einer Datenquelle, wie sie fast alle Workspaces haben. */
const HEADERS = { "notion-version": "2022-06-28" };
const MAX_OBJECTS = 2000;
const MAX_BLOCKS = 1000;
const MAX_BLOCK_DEPTH = 3;
const MAX_TEXT = 100_000;

interface RichText {
  plain_text: string;
}
interface NotionParent {
  type: "page_id" | "database_id" | "block_id" | "workspace" | "data_source_id";
  page_id?: string;
  database_id?: string;
  block_id?: string;
}
interface NotionPage {
  object: "page";
  id: string;
  url?: string;
  /** Adresse im Web, wenn veröffentlicht, sonst null. */
  public_url?: string | null;
  parent: NotionParent;
  archived?: boolean;
  in_trash?: boolean;
  last_edited_time?: string;
  properties: Record<string, NotionProperty>;
}
interface NotionDatabase {
  object: "database";
  id: string;
  url?: string;
  /** Adresse im Web, wenn veröffentlicht, sonst null. */
  public_url?: string | null;
  parent: NotionParent;
  archived?: boolean;
  in_trash?: boolean;
  last_edited_time?: string;
  title: RichText[];
  properties?: Record<string, PropertySchema>;
}
type NotionProperty = { type: string; [key: string]: unknown };
interface NotionBlock {
  id: string;
  type: string;
  has_children: boolean;
  [key: string]: unknown;
}
interface Paged<T> {
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
}

interface ObjectMeta {
  id: string;
  type: "page" | "database";
  url: string | null;
  /** Im Web veröffentlicht. */
  published: boolean;
  [key: string]: unknown;
}

/** Notion-Kennungen mit und ohne Bindestriche vergleichbar machen. */
const plainId = (id: string) => id.replace(/-/g, "").toLowerCase();
const plain = (texts: RichText[] | undefined) => (texts ?? []).map((text) => text.plain_text).join("");

function pageTitle(page: NotionPage): string {
  const title = Object.values(page.properties ?? {}).find((property) => property.type === "title");
  return plain(title?.title as RichText[] | undefined);
}

function itemTitle(item: NotionPage | NotionDatabase): string {
  return item.object === "database" ? plain(item.title) : pageTitle(item);
}

const notion = <T>(ctx: ConnectorContext, path: string, init: { method?: string; body?: unknown } = {}) =>
  bearerJson<T>(ctx, `${API}${path}`, { ...init, headers: HEADERS });

const WRITE_FORBIDDEN =
  "Notion verweigert das Schreiben. Der Integration fehlt vermutlich die Fähigkeit „Inhalte einfügen“: Ein Admin schaltet sie bei Notion ein " +
  "und wählt danach im Quellen-Popup „Neu verbinden“.";

function writeInvalid(detail: string): string {
  if (detail.includes("multiple_data_sources")) return "Diese Datenbank hat mehrere Datenquellen. Dort kann Data Town keine Einträge anlegen.";
  return "Notion lehnt den Inhalt ab. Es wurde nichts geschrieben.";
}

/** Schreiben: braucht bei Notion die Fähigkeit „Inhalte einfügen“. */
const notionWrite = <T>(ctx: ConnectorContext, path: string, method: "POST" | "PATCH", body: unknown) =>
  bearerJson<T>(ctx, `${API}${path}`, { method, body, headers: HEADERS, forbidden: WRITE_FORBIDDEN, invalid: writeInvalid });

// ---- Zustand und Struktur ---------------------------------------------------------------------------------------

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  try {
    const me = await notion<{ name?: string; bot?: { workspace_name?: string } }>(ctx, "/users/me");
    const workspace = me.bot?.workspace_name ?? String(ctx.source.config.account ?? "Notion");
    return [{ id: "access", label: "Zugang", status: "green", message: `Angemeldet bei ${workspace} als ${me.name ?? "Integration"}.` }, TOKEN_CHECK];
  } catch (error) {
    return [{ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
}

/** Alles, was die Integration sieht, über die Suche ohne Suchbegriff. */
async function sharedItems(ctx: ConnectorContext): Promise<(NotionPage | NotionDatabase)[]> {
  const items: (NotionPage | NotionDatabase)[] = [];
  let cursor: string | null = null;
  for (let round = 0; round < 50; round += 1) {
    const page: Paged<NotionPage | NotionDatabase> = await notion(ctx, "/search", {
      method: "POST",
      body: { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) },
    });
    items.push(...page.results.filter((item) => !item.archived && !item.in_trash));
    if (!page.has_more || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return items;
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  // Einträge einer Datenbank sind keine eigenen Objekte.
  const items = (await sharedItems(ctx)).filter((item) => item.object === "database" || !["database_id", "data_source_id"].includes(item.parent.type));
  const byId = new Map(items.map((item) => [plainId(item.id), item]));
  const parentOf = (item: NotionPage | NotionDatabase): string | null => {
    const id = item.parent.page_id ?? item.parent.database_id ?? null;
    return id && byId.has(plainId(id)) ? plainId(id) : null;
  };
  // Pfade von oben nach unten, damit gleiche Namen unter demselben Elternobjekt eindeutig werden.
  const names = new Map<string, string>();
  const taken = new Set<string>();
  const nameOf = (item: NotionPage | NotionDatabase, seen = new Set<string>()): string => {
    const id = plainId(item.id);
    const known = names.get(id);
    if (known) return known;
    const parent = parentOf(item);
    const prefix = parent && !seen.has(id) ? `${nameOf(byId.get(parent)!, new Set([...seen, id]))}/` : "";
    const name = uniqueName(`${prefix}${nameSegment(itemTitle(item))}`, id, taken);
    names.set(id, name);
    return name;
  };
  const objects: DiscoveredObject[] = [];
  for (const item of items.slice(0, MAX_OBJECTS)) {
    const parent = parentOf(item);
    objects.push({
      externalId: plainId(item.id),
      kind: item.object,
      name: nameOf(item),
      metadata: { id: item.id, type: item.object, url: item.url ?? null, published: Boolean(item.public_url) } satisfies ObjectMeta,
      ...(parent ? { parentExternalId: parent } : {}),
    });
  }
  return objects;
}

// ---- Inhalte als Text ---------------------------------------------------------------------------------------------

function propertyText(property: NotionProperty): string {
  const value = property[property.type] as unknown;
  switch (property.type) {
    case "title":
    case "rich_text":
      return plain(value as RichText[]);
    case "number":
      return value === null ? "" : String(value);
    case "select":
    case "status":
      return (value as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return ((value as { name: string }[]) ?? []).map((option) => option.name).join(", ");
    case "date": {
      const date = value as { start: string; end?: string | null } | null;
      return date ? `${date.start}${date.end ? ` – ${date.end}` : ""}` : "";
    }
    case "checkbox":
      return value ? "ja" : "nein";
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return (value as string | null) ?? "";
    case "people":
      return ((value as { name?: string }[]) ?? []).map((person) => person.name ?? "?").join(", ");
    case "relation":
      return `${((value as unknown[]) ?? []).length} verknüpft`;
    case "formula": {
      const formula = value as { type: string; [key: string]: unknown } | null;
      return formula ? String(formula[formula.type] ?? "") : "";
    }
    default:
      return "";
  }
}

function propertiesText(page: NotionPage): string {
  return Object.entries(page.properties ?? {})
    .filter(([, property]) => property.type !== "title")
    .map(([name, property]) => [name, propertyText(property)] as const)
    .filter(([, text]) => text !== "")
    .map(([name, text]) => `${name}: ${text}`)
    .join("\n");
}

function blockLine(block: NotionBlock, indent: string): string | null {
  const data = block[block.type] as { rich_text?: RichText[]; title?: string; checked?: boolean; language?: string; caption?: RichText[]; url?: string } | undefined;
  const text = plain(data?.rich_text);
  switch (block.type) {
    case "paragraph":
      return text ? `${indent}${text}` : "";
    case "heading_1":
      return `${indent}# ${text}`;
    case "heading_2":
      return `${indent}## ${text}`;
    case "heading_3":
      return `${indent}### ${text}`;
    case "bulleted_list_item":
    case "toggle":
      return `${indent}- ${text}`;
    case "numbered_list_item":
      return `${indent}1. ${text}`;
    case "to_do":
      return `${indent}[${data?.checked ? "x" : " "}] ${text}`;
    case "quote":
    case "callout":
      return `${indent}> ${text}`;
    case "code":
      return `${indent}\`\`\`${data?.language ?? ""}\n${text}\n${indent}\`\`\``;
    case "divider":
      return `${indent}---`;
    case "table_row":
      return `${indent}| ${((block.table_row as { cells: RichText[][] }).cells ?? []).map((cell) => plain(cell)).join(" | ")} |`;
    case "bookmark":
    case "embed":
    case "link_preview":
      return `${indent}🔗 ${data?.url ?? ""}`;
    case "image":
    case "file":
    case "pdf":
    case "video":
      return `${indent}[${block.type}${data?.caption?.length ? `: ${plain(data.caption)}` : ""}]`;
    default:
      return null;
  }
}

/**
 * Inhalt einer Seite als Text. Unterseiten und Datenbanken darin erscheinen nur als Titel und nur, wenn die Person
 * sie lesen darf (ihren Inhalt liest die KI über das eigene Objekt).
 */
async function pageBody(ctx: ConnectorContext, pageId: string, objectName: string): Promise<string> {
  const lines: string[] = [];
  let count = 0;
  const walk = async (blockId: string, depth: number): Promise<void> => {
    let cursor: string | null = null;
    do {
      const page: Paged<NotionBlock> = await notion(ctx, `/blocks/${blockId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
      for (const block of page.results) {
        if (++count > MAX_BLOCKS) return;
        const indent = "  ".repeat(depth);
        if (block.type === "child_page" || block.type === "child_database") {
          const title = (block[block.type] as { title?: string }).title ?? "";
          if (!isHidden(ctx, `${objectName}/${nameSegment(title)}`)) {
            lines.push(`${indent}${block.type === "child_page" ? "📄 Unterseite" : "🗂 Datenbank"}: ${objectName}/${nameSegment(title)}`);
          }
          continue;
        }
        const line = blockLine(block, indent);
        if (line !== null) lines.push(line);
        if (block.has_children && depth < MAX_BLOCK_DEPTH) await walk(block.id, depth + 1);
      }
      cursor = page.has_more ? page.next_cursor : null;
    } while (cursor && count <= MAX_BLOCKS);
  };
  await walk(pageId, 0);
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const capped = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt]` : text;
  return count > MAX_BLOCKS ? `${capped}\n\n[… gekürzt nach ${MAX_BLOCKS} Blöcken]` : capped || "(leer)";
}

async function databaseRows(ctx: ConnectorContext, object: SourceObject, limit: number): Promise<ConnectorDocument> {
  const meta = object.metadata as ObjectMeta;
  const result: Paged<NotionPage> = await notion(ctx, `/databases/${meta.id}/query`, { method: "POST", body: { page_size: Math.min(limit, 100) } });
  const rows = result.results.filter((row) => !row.archived && !row.in_trash);
  const text = rows.length
    ? rows.map((row) => [`• ${pageTitle(row) || "Ohne Titel"} (Eintrag ${row.id})`, propertiesText(row).replace(/^/gm, "  ")].filter(Boolean).join("\n")).join("\n")
    : "Keine Einträge.";
  return {
    id: `database:${meta.id}`,
    logRef: `database:${meta.id}`,
    title: object.name,
    url: meta.url ?? undefined,
    objectExternalId: object.externalId,
    text: `${text}${result.has_more ? `\n\n[Weitere Einträge vorhanden; gezeigt werden ${rows.length}.]` : ""}`,
  };
}

// ---- Werkzeuge ---------------------------------------------------------------------------------------------------

function single(target: ToolTarget): SourceObject {
  if (!("object" in target)) throw new Error("Werkzeug erwartet eine Seite oder Datenbank.");
  return target.object;
}

/** Eintrag genau dieser Datenbank: Eine Kennung aus einer anderen Datenbank bleibt unsichtbar. */
async function entryOf(ctx: ConnectorContext, object: SourceObject, entry: string): Promise<NotionPage> {
  const missing = new UserFacingError(`Nicht gefunden: Eintrag ${entry} in ${object.name}.`);
  let page: NotionPage;
  try {
    page = await notion<NotionPage>(ctx, `/pages/${encodeURIComponent(entry)}`);
  } catch (error) {
    if (error instanceof AccessError) throw error;
    throw missing;
  }
  if (!page.parent.database_id || plainId(page.parent.database_id) !== object.externalId || page.archived || page.in_trash) throw missing;
  return page;
}

const pageParam = z.string().min(1).max(1000).describe('Seite oder Datenbank wie in notion_list_pages, z.B. "Wiki/Onboarding"');

const tools: ToolDefinition[] = [
  {
    name: "notion_list_pages",
    actionId: "pages.list",
    title: "Notion: Seiten auflisten",
    description: "Listet die Notion-Seiten und -Datenbanken, die für diesen Zugang freigegeben sind (als Pfad der Titel).",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => ({
        id: `${object.kind}:${(object.metadata as ObjectMeta).id}`,
        title: object.name,
        objectExternalId: object.externalId,
        url: (object.metadata as ObjectMeta).url ?? undefined,
        text: `${object.kind === "database" ? "🗂 Datenbank" : "📄 Seite"}: ${object.name}`,
      }));
    },
  },
  {
    name: "notion_search",
    actionId: "pages.search",
    title: "Notion: Suchen",
    description: "Sucht in den Titeln freigegebener Notion-Seiten, -Datenbanken und Datenbank-Einträge.",
    inputSchema: { query: z.string().min(1).max(200).describe("Suchbegriff"), limit: z.number().int().min(1).max(100).optional() },
    async run(ctx, input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      const byId = new Map(objects.map((object) => [object.externalId, object]));
      const limit = Number(input.limit ?? 20);
      const found: Paged<NotionPage | NotionDatabase> = await notion(ctx, "/search", {
        method: "POST",
        body: { query: String(input.query), page_size: Math.min(limit * 2, 100) },
      });
      const documents: ConnectorDocument[] = [];
      for (const item of found.results) {
        if (item.archived || item.in_trash) continue;
        // Treffer gehören zu ihrem eigenen Objekt oder, bei Einträgen, zu ihrer Datenbank. Alles andere fällt weg.
        const row = item.object === "page" && item.parent.database_id ? byId.get(plainId(item.parent.database_id)) : undefined;
        const owner = byId.get(plainId(item.id)) ?? row;
        if (!owner) continue;
        documents.push({
          id: `${item.object}:${item.id}`,
          title: itemTitle(item) || "Ohne Titel",
          url: item.url,
          updatedAt: item.last_edited_time,
          objectExternalId: owner.externalId,
          text: row ? `Eintrag in ${owner.name}: ${pageTitle(item as NotionPage)} (Eintrag ${item.id})` : `${owner.kind === "database" ? "🗂 Datenbank" : "📄 Seite"}: ${owner.name}`,
        });
        if (documents.length >= limit) break;
      }
      return documents;
    },
  },
  {
    name: "notion_read_page",
    actionId: "pages.read",
    title: "Notion: Seite oder Datenbank lesen",
    description: "Liest eine freigegebene Notion-Seite als Text. Bei einer Datenbank: die Einträge mit ihren Eigenschaften.",
    objectParam: "page",
    inputSchema: { page: pageParam, limit: z.number().int().min(1).max(100).optional().describe("Höchstzahl der Einträge bei Datenbanken") },
    async run(ctx, input, target) {
      const object = single(target);
      const meta = object.metadata as ObjectMeta;
      if (meta.type === "database") return [await databaseRows(ctx, object, Number(input.limit ?? 50))];
      const page = await notion<NotionPage>(ctx, `/pages/${meta.id}`);
      const properties = propertiesText(page);
      const body = await pageBody(ctx, meta.id, object.name);
      return [
        {
          id: `page:${meta.id}`,
          logRef: `page:${meta.id}`,
          title: object.name,
          url: page.url,
          updatedAt: page.last_edited_time,
          objectExternalId: object.externalId,
          text: properties ? `${properties}\n\n${body}` : body,
        },
      ];
    },
  },
  {
    name: "notion_read_entry",
    actionId: "pages.read",
    title: "Notion: Datenbank-Eintrag lesen",
    description: "Liest einen Eintrag einer freigegebenen Notion-Datenbank (Eigenschaften und Inhalt). Die Kennung steht bei notion_read_page.",
    objectParam: "database",
    inputSchema: { database: pageParam, entry: z.string().min(1).max(100).describe("Kennung des Eintrags") },
    async run(ctx, input, target) {
      const object = single(target);
      const meta = object.metadata as ObjectMeta;
      if (meta.type !== "database") throw new UserFacingError(`${object.name} ist keine Datenbank. Seiten liest notion_read_page.`);
      const page = await entryOf(ctx, object, String(input.entry));
      const body = await pageBody(ctx, page.id, object.name);
      return [
        {
          id: `entry:${page.id}`,
          logRef: `entry:${page.id}`,
          title: pageTitle(page) || "Ohne Titel",
          url: page.url,
          updatedAt: page.last_edited_time,
          objectExternalId: object.externalId,
          text: [propertiesText(page), body].filter(Boolean).join("\n\n"),
        },
      ];
    },
  },
];

const FORMAT_HINT = "Einfaches Markdown: Überschriften, Absätze, Listen, Aufgaben (- [ ]), Zitate und Code. Höchstens 99 Blöcke pro Aufruf.";
const titleParam = z.string().trim().min(1).max(200);
const contentParam = z.string().max(100_000);

const writeTools: ToolDefinition[] = [
  {
    name: "notion_create_page",
    actionId: "pages.create",
    title: "Notion: Unterseite anlegen",
    description:
      "Legt unter einer freigegebenen Notion-Seite eine neue Unterseite an. Wird mit der Person gekennzeichnet. In notion_list_pages erscheint sie erst " +
      "nach der nächsten Synchronisierung (stündlich). Einträge einer Datenbank legt notion_create_entry an.",
    objectParam: "parent",
    inputSchema: { parent: pageParam.describe('Elternseite wie in notion_list_pages, z.B. "Wiki"'), title: titleParam.describe("Titel der neuen Seite"), content: contentParam.default("").describe(FORMAT_HINT) },
    async run(ctx, input, target) {
      const object = single(target);
      const meta = object.metadata as ObjectMeta;
      if (meta.type !== "page") throw new UserFacingError(`${object.name} ist eine Datenbank. Einträge legt notion_create_entry an.`);
      const title = String(input.title);
      const page = await notionWrite<NotionPage>(ctx, "/pages", "POST", {
        parent: { page_id: meta.id },
        properties: { title: { title: plainText(title) } },
        children: contentBlocks(String(input.content ?? ""), attributionFooter(ctx)),
      });
      return [{ id: `page:${page.id}`, logRef: `page:${page.id}`, title, url: page.url, text: `Unterseite „${title}“ unter ${object.name} angelegt.` }];
    },
  },
  {
    name: "notion_append",
    actionId: "pages.append",
    title: "Notion: Text anhängen",
    description: "Hängt Text ans Ende einer freigegebenen Notion-Seite oder eines Datenbank-Eintrags an. Vorhandenes bleibt unverändert. Wird mit der Person gekennzeichnet.",
    objectParam: "page",
    inputSchema: {
      page: pageParam,
      entry: z.string().min(1).max(100).optional().describe("Nur bei einer Datenbank: Kennung des Eintrags, wie bei notion_read_page"),
      content: contentParam.min(1).describe(FORMAT_HINT),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const meta = object.metadata as ObjectMeta;
      if (!String(input.content).trim()) throw new UserFacingError("Der Text ist leer.");
      if (meta.type === "database" && !input.entry) throw new UserFacingError(`${object.name} ist eine Datenbank. Bitte im Feld entry den Eintrag angeben.`);
      if (meta.type === "page" && input.entry) throw new UserFacingError(`${object.name} ist eine Seite, keine Datenbank. Bitte das Feld entry weglassen.`);
      const children = contentBlocks(String(input.content), attributionFooter(ctx));
      const entry = meta.type === "database" ? await entryOf(ctx, object, String(input.entry)) : null;
      const id = entry?.id ?? meta.id;
      await notionWrite(ctx, `/blocks/${id}/children`, "PATCH", { children });
      const ref = `${entry ? "entry" : "page"}:${id}`;
      const title = entry ? pageTitle(entry) || "Ohne Titel" : object.name;
      return [{ id: ref, logRef: ref, title, url: entry?.url ?? meta.url ?? undefined, text: `Text an „${title}“ angehängt.` }];
    },
  },
  {
    name: "notion_create_entry",
    actionId: "entries.create",
    title: "Notion: Eintrag anlegen",
    description:
      "Legt einen Eintrag in einer freigegebenen Notion-Datenbank an, mit Titel, Eigenschaften und optional Text. Auswahl und Status nur mit vorhandenen " +
      "Werten. Passt eine Eigenschaft nicht, nennt die Antwort die möglichen. Wird mit der Person gekennzeichnet.",
    objectParam: "database",
    inputSchema: {
      database: pageParam,
      title: titleParam.describe("Titel des Eintrags"),
      properties: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(100)]))
        .default({})
        .describe('Eigenschaften nach Namen, z.B. {"Status": "Offen", "Fällig": "2026-12-31"}'),
      content: contentParam.default("").describe(FORMAT_HINT),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const meta = object.metadata as ObjectMeta;
      if (meta.type !== "database") throw new UserFacingError(`${object.name} ist keine Datenbank. Unterseiten legt notion_create_page an.`);
      const title = String(input.title);
      const children = contentBlocks(String(input.content ?? ""), attributionFooter(ctx));
      const database = await bearerJson<NotionDatabase>(ctx, `${API}/databases/${meta.id}`, { headers: HEADERS, invalid: writeInvalid });
      const properties = entryProperties(database.properties ?? {}, title, (input.properties ?? {}) as Record<string, PropertyInput>);
      const page = await notionWrite<NotionPage>(ctx, "/pages", "POST", { parent: { database_id: meta.id }, properties, children });
      return [{ id: `entry:${page.id}`, logRef: `entry:${page.id}`, title, url: page.url, text: `Eintrag „${title}“ in ${object.name} angelegt (Eintrag ${page.id}).` }];
    },
  },
];

export const notionConnector: Connector = {
  kind: "notion",
  label: "Notion",
  maxAccessLevel: "draft",
  actions: [
    { id: "pages.list", label: "Seiten auflisten", level: "read" },
    { id: "pages.search", label: "Suchen", level: "read" },
    { id: "pages.read", label: "Seite lesen", level: "read" },
    { id: "pages.create", label: "Unterseite anlegen", level: "draft" },
    { id: "pages.append", label: "Text anhängen", level: "draft" },
    { id: "entries.create", label: "Eintrag anlegen", level: "draft" },
  ],
  tools: [...tools, ...writeTools],
  healthCheck,
  listObjects,
  publicNote(object) {
    return (object.metadata as Partial<ObjectMeta>).published ? "In Notion im Web veröffentlicht" : null;
  },
  oauth: {
    authorizeUrl: () => `${API}/oauth/authorize`,
    tokenUrl: () => `${API}/oauth/token`,
    scopes: [],
    authorizeParams: { owner: "user" },
    clientAuth: "basic",
    tokenFormat: "json",
    async describe(_fetcher, _accessToken, token) {
      return { account: typeof token.workspace_name === "string" && token.workspace_name ? token.workspace_name : "Notion", workspaceId: token.workspace_id ?? null };
    },
  },
};
