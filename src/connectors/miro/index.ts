import { z } from "zod";
import { bearerJson, escapeHtml, htmlToText, nameSegment, TOKEN_CHECK, uniqueName } from "../http.js";
import {
  attributionFooter,
  levelAllows,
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
import { besideContent, insideFrame, readingOrder, type Placed, type Point, type Size } from "./layout.js";

/**
 * Miro-Connector (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“), Zugangsmuster B: eine eigene Miro-App des Kunden, einmal
 * per OAuth für ein Team angemeldet (zweites Schloss: die App sieht nur dieses Team). Objekte: Boards, darüber ihre
 * Bereiche (Miro-Spaces) als Ordner. Miro nennt zu einem Board nur die Kennung des Bereichs, den Namen gibt ein Admin.
 * Stufen (KONZEPT.md, Abschnitt 8, „✏️ bei Miro“):
 * - 👁 Boards auflisten, Board lesen,
 * - ✏️ Haftnotizen, Text und Rahmen anlegen: nur Neues, mit Hinweis, für wen es erstellt wurde. Der Scope boards:write
 *   erlaubt bei Miro auch Ändern und Löschen, die Grenze setzt data-town durch (es gibt dafür keine Werkzeuge).
 */

const API = "https://api.miro.com";
const MAX_OBJECTS = 2000;
const MAX_ITEMS = 500;
/** So viele Elemente berücksichtigt data-town, um einen freien Platz zu finden. */
const MAX_LAYOUT_ITEMS = 2000;
/** Grenze von Miro pro Sammelaufruf. */
const MAX_NOTES = 20;
const NOTE: Size = { width: 200, height: 230 };
const TEXT_WIDTH = 400;
/** Platz für 20 Notizen (5 × 4). */
const FRAME: Size = { width: 1120, height: 1020 };
const WRITE_ACTIONS = ["notes.create", "texts.create", "frames.create"];
const WRITE_HINT =
  "Miro verweigert das Schreiben. Entweder fehlt der Miro-App der Scope boards:write (ein Admin ergänzt ihn und wählt danach im Quellen-Popup " +
  "„Neu verbinden“), oder das angemeldete Konto darf dieses Board nicht bearbeiten.";

interface TokenInfo {
  team?: { id?: string; name?: string };
  user?: { id?: string; name?: string };
  scopes?: string[];
}
interface Board {
  id: string;
  name: string;
  viewLink?: string;
  /** Bereich (Space, früher Projekt) des Boards. Den Namen liefert Miro nur im Enterprise-Tarif. */
  project?: { id?: string } | null;
  policy?: { sharingPolicy?: { access?: string; accessPasswordRequired?: boolean } };
  modifiedAt?: string;
}
interface Item extends Placed {
  id: string;
  type: string;
  data?: { content?: string; title?: string; description?: string };
  parent?: { id?: string } | null;
}

interface BoardMeta {
  id: string;
  viewLink: string | null;
  /** Öffentlicher Zugriff auf das Board: private, view, comment oder edit. null = von Miro nicht gemeldet. */
  publicAccess: string | null;
  publicPassword: boolean;
  [key: string]: unknown;
}

/** Was jeder mit dem Link darf. Zugriff nur für Team oder Firma zählt nicht als öffentlich. */
const PUBLIC_ACCESS: Record<string, string> = { view: "ansehen", comment: "kommentieren", edit: "bearbeiten" };

const miro = <T>(ctx: ConnectorContext, path: string) => bearerJson<T>(ctx, `${API}${path}`);
const miroCreate = <T>(ctx: ConnectorContext, meta: BoardMeta, path: string, body: unknown) =>
  bearerJson<T>(ctx, `${API}/v2/boards/${encodeURIComponent(meta.id)}/${path}`, {
    method: "POST",
    body,
    forbidden: WRITE_HINT,
    notFound: WRITE_HINT,
    invalid: () => "Miro lehnt den Inhalt ab. Es wurde nichts geschrieben.",
  });

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  try {
    const info = await miro<TokenInfo>(ctx, "/v1/oauth-token");
    const checks: HealthCheck[] = [
      { id: "access", label: "Zugang", status: "green", message: `Angemeldet für Team ${info.team?.name ?? "?"} als ${info.user?.name ?? "?"}.` },
      TOKEN_CHECK,
    ];
    if (levelAllows(ctx.source.accessLevel, "draft") && info.scopes && !info.scopes.includes("boards:write")) {
      checks.push({
        id: "permissions",
        label: "Rechte",
        status: "yellow",
        message: "Zum Schreiben fehlt der Miro-App der Scope boards:write. Bitte in der App ergänzen und danach „Neu verbinden“.",
        disables: WRITE_ACTIONS,
        reason: "Der Miro-App fehlt boards:write",
      });
    }
    return checks;
  } catch (error) {
    return [{ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  const boards: Board[] = [];
  for (let offset = 0; boards.length < MAX_OBJECTS; offset += 50) {
    const page = await miro<{ data: Board[]; total?: number }>(ctx, `/v2/boards?limit=50&offset=${offset}&sort=alphabetically`);
    boards.push(...page.data);
    if (page.data.length < 50 || (page.total !== undefined && offset + 50 >= page.total)) break;
  }
  const objects: DiscoveredObject[] = [];
  const taken = new Set<string>();
  const names = (ctx.source.config.objectNames ?? {}) as Record<string, string>;
  // Vorläufiger Name aus der Kennung, nicht aus den Boards darin: Er steht vor jedem Board und würde der KI sonst
  // Titel gesperrter Boards verraten. Zuerst die Bereiche, damit ein gleichnamiges Board ausweicht.
  const spaces = new Map<string, string>();
  for (const id of new Set(boards.flatMap((board) => (board.project?.id ? [String(board.project.id)] : [])))) {
    const externalId = `space:${id}`;
    const name = uniqueName(names[externalId] ?? `Bereich ${id.replace(/[^A-Za-z0-9]/g, "").slice(-4)}`, id, taken);
    spaces.set(id, name);
    objects.push({ externalId, kind: "space", name, metadata: {} });
  }
  for (const board of boards) {
    const space = board.project?.id ? String(board.project.id) : null;
    const prefix = space ? `${spaces.get(space)}/` : "";
    objects.push({
      externalId: board.id,
      kind: "board",
      name: uniqueName(`${prefix}${nameSegment(board.name)}`, board.id, taken),
      metadata: {
        id: board.id,
        viewLink: board.viewLink ?? null,
        publicAccess: board.policy?.sharingPolicy?.access ?? null,
        publicPassword: board.policy?.sharingPolicy?.accessPasswordRequired === true,
      } satisfies BoardMeta,
      ...(space ? { parentExternalId: `space:${space}`, inheritIfUnclassified: true } : {}),
    });
  }
  return objects;
}

const ITEM_LABELS: Record<string, string> = { sticky_note: "Notiz", text: "Text", shape: "Form", card: "Karte", app_card: "Karte", frame: "Rahmen", document: "Dokument", image: "Bild" };

/** Mitte und Größe, gerundet, z.B. "x 120, y 135, 200×230". Leer, wenn Miro keine Position nennt. */
function placeText(item: Item): string {
  const { position, geometry } = item;
  if (position?.x === undefined || position.y === undefined) return "";
  const size = geometry?.width !== undefined && geometry.height !== undefined ? `, ${Math.round(geometry.width)}×${Math.round(geometry.height)}` : "";
  return `x ${Math.round(position.x)}, y ${Math.round(position.y)}${size}`;
}

function itemLine(item: Item): string | null {
  const parts = [item.data?.title, item.data?.content, item.data?.description].filter((part): part is string => Boolean(part)).map(htmlToText).filter(Boolean);
  // Bilder gehören auch ohne Titel zur Anordnung, leere Formen nicht.
  if (!parts.length && item.type !== "image") return null;
  const label = [ITEM_LABELS[item.type] ?? item.type, placeText(item)].filter(Boolean).join(" · ");
  return `[${label}] ${parts.join(" – ") || "(ohne Titel)"}`;
}

/** Board als Text: erst alles außerhalb von Rahmen, dann jeder Rahmen mit seinem Inhalt, jeweils in Lesereihenfolge. */
function boardText(items: Item[]): string {
  const frames = readingOrder(items.filter((item) => item.type === "frame"));
  const frameIds = new Set(frames.map((frame) => frame.id));
  const linesOf = (belongs: (item: Item) => boolean) =>
    readingOrder(items.filter((item) => item.type !== "frame" && belongs(item)))
      .map(itemLine)
      .filter((line): line is string => line !== null);
  const outside = linesOf((item) => !item.parent?.id || !frameIds.has(item.parent.id));
  const sections = frames.map((frame) => {
    const details = [placeText(frame), `Kennung ${frame.id}`].filter(Boolean).join(", ");
    return `## Rahmen „${frameTitle(frame)}“ (${details})\n${linesOf((item) => item.parent?.id === frame.id).join("\n") || "(keine Inhalte mit Text)"}`;
  });
  if (!outside.length && !sections.length) return "(keine Inhalte mit Text)";
  const legend = items.some((item) => placeText(item))
    ? ["x und y: Mitte des Elements, nach rechts und nach unten, gemessen ab der Board-Mitte, in einem Rahmen ab dessen linker oberer Ecke. Danach Breite×Höhe."]
    : [];
  return [...legend, ...(outside.length ? [frames.length ? `## Außerhalb von Rahmen\n${outside.join("\n")}` : outside.join("\n")] : []), ...sections].join("\n\n");
}

async function boardItems(ctx: ConnectorContext, meta: BoardMeta, max: number): Promise<Item[]> {
  const items: Item[] = [];
  let cursor: string | undefined;
  do {
    const page = await miro<{ data: Item[]; cursor?: string }>(ctx, `/v2/boards/${encodeURIComponent(meta.id)}/items?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    items.push(...page.data);
    cursor = page.cursor || undefined;
  } while (cursor && items.length < max);
  return items;
}

const frameTitle = (item: Item) => htmlToText(item.data?.title ?? "Rahmen");
const boardParam = z.string().min(1).max(500).describe('Name des Boards wie in miro_list_boards, z.B. "Roadmap" oder mit Bereich "Marketing/Roadmap"');

function boardOf(target: ToolTarget): SourceObject {
  const object = (target as { object: SourceObject }).object;
  if (object.kind !== "board") throw new UserFacingError(`${object.name} ist ein Bereich, kein Board. Bitte ein Board angeben, wie in miro_list_boards.`);
  return object;
}

const tools: ToolDefinition[] = [
  {
    name: "miro_list_boards",
    actionId: "boards.list",
    title: "Miro: Boards auflisten",
    description: "Listet die Miro-Boards, die für diesen Zugang freigegeben sind (in einem Bereich als „Bereich/Board“).",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = ("objects" in target ? target.objects : [target.object]).filter((object) => object.kind === "board");
      return objects.map((object) => ({
        id: `board:${(object.metadata as BoardMeta).id}`,
        title: object.name,
        url: (object.metadata as BoardMeta).viewLink ?? undefined,
        objectExternalId: object.externalId,
        text: `🧩 Board: ${object.name}`,
      }));
    },
  },
  {
    name: "miro_read_board",
    actionId: "boards.read",
    title: "Miro: Board lesen",
    description: `Liest die Inhalte eines freigegebenen Miro-Boards als Text (Notizen, Texte, Formen, Karten, Bilder; höchstens ${MAX_ITEMS} Elemente), nach Rahmen gruppiert, in Lesereihenfolge und mit Position und Größe. Ein Bild des Boards gibt es nicht.`,
    objectParam: "board",
    inputSchema: { board: boardParam },
    async run(ctx, _input, target) {
      const object = boardOf(target);
      const meta = object.metadata as BoardMeta;
      const items = await boardItems(ctx, meta, MAX_ITEMS);
      const truncated = items.length >= MAX_ITEMS ? `\n\n[… gekürzt nach ${MAX_ITEMS} Elementen]` : "";
      return [
        {
          id: `board:${meta.id}`,
          logRef: `board:${meta.id}`,
          title: object.name,
          url: meta.viewLink ?? undefined,
          objectExternalId: object.externalId,
          text: `${boardText(items)}${truncated}`,
        },
      ];
    },
  },
];

// ---- ✏️ Anlegen -------------------------------------------------------------------------------------------------------

/** Text der KI als HTML für Miro, darunter der Hinweis, für wen es erstellt wurde. */
function contentHtml(ctx: ConnectorContext, text: string): string {
  const lines = [...text.trim().split(/\r?\n/), attributionFooter(ctx)];
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

/** Freie Plätze im genannten Rahmen oder rechts neben dem Inhalt des Boards. */
async function place(ctx: ConnectorContext, meta: BoardMeta, size: Size, count: number, frameName?: string): Promise<{ points: Point[]; parent?: { id: string } }> {
  const items = await boardItems(ctx, meta, MAX_LAYOUT_ITEMS);
  if (!frameName) return { points: besideContent(items.filter((item) => !item.parent?.id), size, count) };
  const wanted = frameName.trim().toLowerCase();
  const frames = items.filter((item) => item.type === "frame" && (item.id === frameName.trim() || frameTitle(item).toLowerCase() === wanted));
  if (frames.length === 0) throw new UserFacingError(`Den Rahmen „${frameName}“ gibt es auf diesem Board nicht.`);
  if (frames.length > 1) throw new UserFacingError(`Es gibt mehrere Rahmen „${frameName}“. Bitte einen Rahmen mit eindeutigem Namen angeben.`);
  const frame = frames[0]!;
  const points = insideFrame(
    { width: frame.geometry?.width ?? 0, height: frame.geometry?.height ?? 0 },
    items.filter((item) => item.parent?.id === frame.id),
    size,
    count,
  );
  if (!points) throw new UserFacingError(`Im Rahmen „${frameName}“ ist nicht genug Platz. Es wurde nichts geschrieben. Bitte ohne Rahmen anlegen oder einen neuen Rahmen nehmen.`);
  return { points, parent: { id: frame.id } };
}

function created(meta: BoardMeta, id: string, title: string, text: string): ConnectorDocument {
  return { id: `item:${id}`, logRef: `item:${id}`, title, url: meta.viewLink ?? undefined, text };
}

const frameParam = z.string().min(1).max(500).optional().describe("Name eines vorhandenen Rahmens wie in miro_read_board, oder seine Kennung. Ohne Angabe neben den vorhandenen Inhalten");

const writeTools: ToolDefinition[] = [
  {
    name: "miro_create_notes",
    actionId: "notes.create",
    title: "Miro: Haftnotizen anlegen",
    description: `Legt bis zu ${MAX_NOTES} Haftnotizen auf einem freigegebenen Miro-Board an, auf freiem Platz. Vorhandenes bleibt unverändert. Jede Notiz wird mit der Person gekennzeichnet.`,
    objectParam: "board",
    inputSchema: { board: boardParam, notes: z.array(z.string().trim().min(1).max(500)).min(1).max(MAX_NOTES).describe("Text je Notiz, kurz halten"), frame: frameParam },
    async run(ctx, input, target) {
      const object = boardOf(target);
      const meta = object.metadata as BoardMeta;
      const notes = input.notes as string[];
      const { points, parent } = await place(ctx, meta, NOTE, notes.length, input.frame as string | undefined);
      // Sammelaufruf: Miro legt alle an oder keine.
      const result = await miroCreate<{ data: Item[] }>(
        ctx,
        meta,
        "items/bulk",
        notes.map((note, index) => ({
          type: "sticky_note",
          data: { content: contentHtml(ctx, note), shape: "square" },
          position: points[index],
          geometry: { width: NOTE.width },
          ...(parent ? { parent } : {}),
        })),
      );
      return result.data.map((item, index) => created(meta, item.id, `Notiz ${index + 1}`, `Haftnotiz auf ${object.name} angelegt.`));
    },
  },
  {
    name: "miro_create_text",
    actionId: "texts.create",
    title: "Miro: Text anlegen",
    description: "Legt einen Text auf einem freigegebenen Miro-Board an, auf freiem Platz. Vorhandenes bleibt unverändert. Wird mit der Person gekennzeichnet.",
    objectParam: "board",
    inputSchema: { board: boardParam, text: z.string().trim().min(1).max(5000).describe("Text ohne Markdown, Zeilenumbrüche bleiben"), frame: frameParam },
    async run(ctx, input, target) {
      const object = boardOf(target);
      const meta = object.metadata as BoardMeta;
      const text = String(input.text);
      // Die Höhe bestimmt Miro selbst, hier großzügig geschätzt (Schriftgröße 14).
      const rows = [...text.split("\n"), attributionFooter(ctx)].reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 45)), 0);
      const { points, parent } = await place(ctx, meta, { width: TEXT_WIDTH, height: rows * 24 }, 1, input.frame as string | undefined);
      const item = await miroCreate<Item>(ctx, meta, "texts", {
        data: { content: contentHtml(ctx, text) },
        style: { textAlign: "left" },
        position: points[0],
        geometry: { width: TEXT_WIDTH },
        ...(parent ? { parent } : {}),
      });
      return [created(meta, item.id, "Text", `Text auf ${object.name} angelegt.`)];
    },
  },
  {
    name: "miro_create_frame",
    actionId: "frames.create",
    title: "Miro: Rahmen anlegen",
    description: `Legt einen leeren Rahmen neben den vorhandenen Inhalten eines freigegebenen Miro-Boards an, mit Platz für ${MAX_NOTES} Haftnotizen. Die Kennung in der Antwort lässt sich als „frame“ bei Notizen und Text angeben.`,
    objectParam: "board",
    inputSchema: { board: boardParam, title: z.string().trim().min(1).max(200).describe("Titel des Rahmens") },
    async run(ctx, input, target) {
      const object = boardOf(target);
      const meta = object.metadata as BoardMeta;
      const title = String(input.title);
      const { points } = await place(ctx, meta, FRAME, 1);
      const item = await miroCreate<Item>(ctx, meta, "frames", {
        data: { title: `${title} (${attributionFooter(ctx)})`, format: "custom", type: "freeform" },
        position: points[0],
        geometry: FRAME,
      });
      return [created(meta, item.id, title, `Rahmen „${title}“ auf ${object.name} angelegt (Kennung ${item.id}).`)];
    },
  },
];

export const miroConnector: Connector = {
  kind: "miro",
  label: "Miro",
  maxAccessLevel: "draft",
  actions: [
    { id: "boards.list", label: "Boards auflisten", level: "read" },
    { id: "boards.read", label: "Board lesen", level: "read" },
    { id: "notes.create", label: "Haftnotizen anlegen", level: "draft" },
    { id: "texts.create", label: "Text anlegen", level: "draft" },
    { id: "frames.create", label: "Rahmen anlegen", level: "draft" },
  ],
  tools: [...tools, ...writeTools],
  healthCheck,
  listObjects,
  namedHere: ["space"],
  publicNote(object) {
    const { publicAccess, publicPassword } = object.metadata as Partial<BoardMeta>;
    const can = publicAccess ? PUBLIC_ACCESS[publicAccess] : undefined;
    return can ? `In Miro per Link öffentlich: ${can}${publicPassword ? ", mit Passwort" : ""}` : null;
  },
  oauth: {
    authorizeUrl: () => "https://miro.com/oauth/authorize",
    tokenUrl: () => `${API}/v1/oauth/token`,
    // Die Scopes (boards:read, zum Schreiben auch boards:write) stehen in den Einstellungen der Miro-App.
    scopes: [],
    clientAuth: "body",
    async describe(fetcher, accessToken, token) {
      const response = await fetcher(`${API}/v1/oauth-token`, { headers: { authorization: `Bearer ${accessToken}` } }).catch(() => null);
      const info = response?.ok ? ((await response.json()) as TokenInfo) : {};
      return { account: info.team?.name ?? (typeof token.team_id === "string" ? `Team ${token.team_id}` : "Miro"), teamId: info.team?.id ?? token.team_id ?? null };
    },
  },
};
