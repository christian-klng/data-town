import { z } from "zod";
import { bearerJson, htmlToText, nameSegment, TOKEN_CHECK, uniqueName } from "../http.js";
import type { Connector, ConnectorContext, DiscoveredObject, HealthCheck, SourceObject, ToolDefinition } from "../types.js";

/**
 * Miro-Connector (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“), Zugangsmuster B: eine eigene Miro-App des Kunden, einmal
 * per OAuth für ein Team angemeldet (zweites Schloss: die App sieht nur dieses Team). Objekte: Boards.
 * Stufen: nur 👁 (Boards auflisten, Board lesen).
 */

const API = "https://api.miro.com";
const MAX_OBJECTS = 2000;
const MAX_ITEMS = 500;

interface TokenInfo {
  team?: { id?: string; name?: string };
  user?: { id?: string; name?: string };
  scopes?: string[];
}
interface Board {
  id: string;
  name: string;
  viewLink?: string;
  policy?: { sharingPolicy?: { access?: string; accessPasswordRequired?: boolean } };
  modifiedAt?: string;
}
interface Item {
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

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  try {
    const info = await miro<TokenInfo>(ctx, "/v1/oauth-token");
    return [
      { id: "access", label: "Zugang", status: "green", message: `Angemeldet für Team ${info.team?.name ?? "?"} als ${info.user?.name ?? "?"}.` },
      TOKEN_CHECK,
    ];
  } catch (error) {
    return [{ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  const objects: DiscoveredObject[] = [];
  const taken = new Set<string>();
  for (let offset = 0; objects.length < MAX_OBJECTS; offset += 50) {
    const page = await miro<{ data: Board[]; total?: number }>(ctx, `/v2/boards?limit=50&offset=${offset}&sort=alphabetically`);
    for (const board of page.data) {
      objects.push({
        externalId: board.id,
        kind: "board",
        name: uniqueName(nameSegment(board.name), board.id, taken),
        metadata: {
          id: board.id,
          viewLink: board.viewLink ?? null,
          publicAccess: board.policy?.sharingPolicy?.access ?? null,
          publicPassword: board.policy?.sharingPolicy?.accessPasswordRequired === true,
        } satisfies BoardMeta,
      });
    }
    if (page.data.length < 50 || (page.total !== undefined && offset + 50 >= page.total)) break;
  }
  return objects;
}

function itemLine(item: Item): string | null {
  const parts = [item.data?.title, item.data?.content, item.data?.description].filter((part): part is string => Boolean(part)).map(htmlToText).filter(Boolean);
  if (!parts.length) return null;
  const label: Record<string, string> = { sticky_note: "Notiz", text: "Text", shape: "Form", card: "Karte", app_card: "Karte", frame: "Rahmen", document: "Dokument", image: "Bild" };
  return `[${label[item.type] ?? item.type}] ${parts.join(" – ")}`;
}

const tools: ToolDefinition[] = [
  {
    name: "miro_list_boards",
    actionId: "boards.list",
    title: "Miro: Boards auflisten",
    description: "Listet die Miro-Boards, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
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
    description: `Liest die Inhalte eines freigegebenen Miro-Boards als Text (Notizen, Texte, Formen, Karten, Rahmen; höchstens ${MAX_ITEMS} Elemente).`,
    objectParam: "board",
    inputSchema: { board: z.string().min(1).max(500).describe("Name des Boards wie in miro_list_boards") },
    async run(ctx, _input, target) {
      const object = (target as { object: SourceObject }).object;
      const meta = object.metadata as BoardMeta;
      const items: Item[] = [];
      let cursor: string | undefined;
      do {
        const page = await miro<{ data: Item[]; cursor?: string }>(ctx, `/v2/boards/${encodeURIComponent(meta.id)}/items?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        items.push(...page.data);
        cursor = page.cursor || undefined;
      } while (cursor && items.length < MAX_ITEMS);
      const frames = new Map(items.filter((item) => item.type === "frame").map((item) => [item.id, htmlToText(item.data?.title ?? "Rahmen")]));
      const lines = items
        .filter((item) => item.type !== "frame")
        .map((item) => {
          const line = itemLine(item);
          const frame = item.parent?.id ? frames.get(item.parent.id) : undefined;
          return line && frame ? `${line} (im Rahmen „${frame}“)` : line;
        })
        .filter((line): line is string => line !== null);
      const truncated = items.length >= MAX_ITEMS ? `\n\n[… gekürzt nach ${MAX_ITEMS} Elementen]` : "";
      return [
        {
          id: `board:${meta.id}`,
          logRef: `board:${meta.id}`,
          title: object.name,
          url: meta.viewLink ?? undefined,
          objectExternalId: object.externalId,
          text: `${frames.size ? `Rahmen: ${[...frames.values()].join(", ")}\n\n` : ""}${lines.join("\n") || "(keine Inhalte mit Text)"}${truncated}`,
        },
      ];
    },
  },
];

export const miroConnector: Connector = {
  kind: "miro",
  label: "Miro",
  maxAccessLevel: "read",
  actions: [
    { id: "boards.list", label: "Boards auflisten", level: "read" },
    { id: "boards.read", label: "Board lesen", level: "read" },
  ],
  tools,
  healthCheck,
  listObjects,
  publicNote(object) {
    const { publicAccess, publicPassword } = object.metadata as Partial<BoardMeta>;
    const can = publicAccess ? PUBLIC_ACCESS[publicAccess] : undefined;
    return can ? `In Miro per Link öffentlich: ${can}${publicPassword ? ", mit Passwort" : ""}` : null;
  },
  oauth: {
    authorizeUrl: () => "https://miro.com/oauth/authorize",
    tokenUrl: () => `${API}/v1/oauth/token`,
    // Die Scopes (boards:read) stehen in den Einstellungen der Miro-App.
    scopes: [],
    clientAuth: "body",
    async describe(fetcher, accessToken, token) {
      const response = await fetcher(`${API}/v1/oauth-token`, { headers: { authorization: `Bearer ${accessToken}` } }).catch(() => null);
      const info = response?.ok ? ((await response.json()) as TokenInfo) : {};
      return { account: info.team?.name ?? (typeof token.team_id === "string" ? `Team ${token.team_id}` : "Miro"), teamId: info.team?.id ?? token.team_id ?? null };
    },
  },
};
