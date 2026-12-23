import { z } from "zod";
import { bearerJson, escapeHtml, htmlToText, nameSegment, TOKEN_CHECK, uniqueName } from "../http.js";
import type { OAuthCredentials } from "../../access/oauth.js";
import {
  attributionFooter,
  levelAllows,
  UserFacingError,
  type Connector,
  type ConnectorContext,
  type DiscoveredObject,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";

/**
 * MS-Teams-Connector über Microsoft Graph (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“), Zugangsmuster B: eine eigene
 * Entra-App des Kunden, einmal per OAuth mit einem Konto angemeldet. Das Konto sieht die Teams, in denen es Mitglied ist.
 * Objekte: Teams mit ihren Kanälen. Stufen (KONZEPT.md, Abschnitt 8, „⚡ bei Teams“):
 * - 👁 Kanäle auflisten, Nachrichten eines Kanals lesen,
 * - ⚡ Nachricht senden, auf eine Nachricht antworten: sofort für alle im Kanal sichtbar, unter dem angemeldeten Konto,
 *   mit Fußzeile, für wen. Keine Erwähnungen, keine Chats. ✏️ gibt es nicht, einen Entwurf kennt Teams nicht.
 * Zum Lesen von Kanalnachrichten muss ein Admin des Tenants der App zustimmen (ChannelMessage.Read.All).
 */

const GRAPH = "https://graph.microsoft.com/v1.0";
const MAX_TEAMS = 200;
const CONSENT_HINT =
  "Microsoft verweigert das Lesen der Nachrichten. Ein Admin des Microsoft-Tenants muss der App die Berechtigung ChannelMessage.Read.All erteilen.";

const SEND_SCOPE = "ChannelMessage.Send";
const SEND_HINT =
  `Microsoft verweigert das Senden. Entweder fehlt die Berechtigung ${SEND_SCOPE} (ein Admin ergänzt sie in der Entra-App und wählt danach im ` +
  "Quellen-Popup „Neu verbinden“), oder das angemeldete Konto darf in diesem Kanal nicht schreiben.";

interface TeamMeta {
  teamId: string;
  channelId?: string;
  webUrl?: string | null;
  [key: string]: unknown;
}
interface GraphList<T> {
  value: T[];
  "@odata.nextLink"?: string;
}
interface Message {
  id: string;
  messageType: string;
  createdDateTime: string;
  deletedDateTime?: string | null;
  subject?: string | null;
  from?: { user?: { displayName?: string } | null; application?: { displayName?: string } | null } | null;
  body?: { contentType?: string; content?: string };
  webUrl?: string;
}

const graph = <T>(ctx: ConnectorContext, path: string, forbidden?: string) => bearerJson<T>(ctx, path.startsWith("http") ? path : `${GRAPH}${path}`, { forbidden });

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  try {
    const me = await graph<{ displayName?: string; userPrincipalName?: string }>(ctx, "/me");
    const checks: HealthCheck[] = [{ id: "access", label: "Zugang", status: "green", message: `Angemeldet als ${me.userPrincipalName ?? me.displayName ?? "?"}.` }, TOKEN_CHECK];
    if (levelAllows(ctx.source.accessLevel, "execute") && !(await ctx.credentials.get<OAuthCredentials>()).scopes?.includes(SEND_SCOPE)) {
      checks.push({
        id: "permissions",
        label: "Rechte",
        status: "yellow",
        message: `Zum Senden fehlt ${SEND_SCOPE}. Bitte in der Entra-App ergänzen und danach „Neu verbinden“.`,
        disables: ["messages.send", "messages.reply"],
        reason: `${SEND_SCOPE} fehlt, bitte neu verbinden`,
      });
    }
    return checks;
  } catch (error) {
    return [{ id: "access", label: "Zugang", status: "red", message: error instanceof Error ? error.message : String(error) }];
  }
}

async function listObjects(ctx: ConnectorContext): Promise<DiscoveredObject[]> {
  const teams = await graph<GraphList<{ id: string; displayName: string; webUrl?: string }>>(ctx, "/me/joinedTeams");
  const objects: DiscoveredObject[] = [];
  const taken = new Set<string>();
  for (const team of teams.value.slice(0, MAX_TEAMS)) {
    const teamName = uniqueName(nameSegment(team.displayName), team.id, taken);
    objects.push({ externalId: `team:${team.id}`, kind: "team", name: teamName, metadata: { teamId: team.id, webUrl: team.webUrl ?? null } satisfies TeamMeta });
    const channels = await graph<GraphList<{ id: string; displayName: string; webUrl?: string }>>(ctx, `/teams/${encodeURIComponent(team.id)}/channels`);
    for (const channel of channels.value) {
      objects.push({
        externalId: `channel:${channel.id}`,
        kind: "channel",
        name: uniqueName(`${teamName}/${nameSegment(channel.displayName)}`, channel.id, taken),
        metadata: { teamId: team.id, channelId: channel.id, webUrl: channel.webUrl ?? null } satisfies TeamMeta,
        parentExternalId: `team:${team.id}`,
      });
    }
  }
  return objects;
}

const channelParam = z.string().min(1).max(500).describe('Kanal wie in teams_list_channels, z.B. "Vertrieb/Allgemein"');

function channelOf(target: ToolTarget): { object: SourceObject; path: string } {
  const object = (target as { object: SourceObject }).object;
  const meta = object.metadata as TeamMeta;
  if (object.kind !== "channel" || !meta.channelId) {
    throw new UserFacingError(`${object.name} ist ein Team, kein Kanal. Bitte einen Kanal angeben, z.B. "${object.name}/Allgemein".`);
  }
  return { object, path: `/teams/${encodeURIComponent(meta.teamId)}/channels/${encodeURIComponent(meta.channelId)}/messages` };
}

const tools: ToolDefinition[] = [
  {
    name: "teams_list_channels",
    actionId: "channels.list",
    title: "Teams: Kanäle auflisten",
    description: "Listet die Teams-Kanäle, die für diesen Zugang freigegeben sind (als „Team/Kanal“).",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = ("objects" in target ? target.objects : [target.object]).filter((object) => object.kind === "channel");
      return objects.map((object) => ({
        id: object.externalId,
        title: object.name,
        url: (object.metadata as TeamMeta).webUrl ?? undefined,
        objectExternalId: object.externalId,
        text: `# ${object.name}`,
      }));
    },
  },
  {
    name: "teams_read_messages",
    actionId: "messages.read",
    title: "Teams: Nachrichten lesen",
    description: "Liest die neuesten Nachrichten eines freigegebenen Teams-Kanals (ohne Antworten im Verlauf).",
    objectParam: "channel",
    inputSchema: {
      channel: channelParam,
      limit: z.number().int().min(1).max(50).optional(),
    },
    async run(ctx, input, target) {
      const { object, path } = channelOf(target);
      const top = Number(input.limit ?? 20);
      const result = await graph<GraphList<Message>>(
        ctx,
        `${path}?$top=${top}`,
        CONSENT_HINT,
      );
      return result.value
        .filter((message) => message.messageType === "message" && !message.deletedDateTime)
        .slice(0, top)
        .map((message) => {
          const author = message.from?.user?.displayName ?? message.from?.application?.displayName ?? "?";
          const body = message.body?.contentType === "html" ? htmlToText(message.body.content ?? "") : (message.body?.content ?? "");
          return {
            id: `message:${message.id}`,
            title: message.subject || `Nachricht von ${author}`,
            url: message.webUrl,
            updatedAt: message.createdDateTime,
            objectExternalId: object.externalId,
            text: `Von: ${author}\n\n${body || "(ohne Text)"}`,
          };
        });
    },
  },
];

// ---- ⚡ Senden --------------------------------------------------------------------------------------------------------

/** Text der KI als HTML: Zeilen und Links bleiben, alles andere (auch <at>-Erwähnungen) ist sichtbarer Text. */
function messageHtml(ctx: ConnectorContext, text: string): string {
  const parts = text.trim().split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)])/);
  const html = parts.map((part, index) => (index % 2 ? `<a href="${escapeHtml(part)}">${escapeHtml(part)}</a>` : escapeHtml(part))).join("");
  return `<p>${html.replace(/\r?\n/g, "<br>")}</p><p><em>${escapeHtml(attributionFooter(ctx))}</em></p>`;
}

const send = (ctx: ConnectorContext, path: string, text: string, notFound?: string) =>
  bearerJson<Message>(ctx, `${GRAPH}${path}`, {
    method: "POST",
    body: { body: { contentType: "html", content: messageHtml(ctx, text) } },
    forbidden: SEND_HINT,
    invalid: () => "Microsoft lehnt die Nachricht ab. Es wurde nichts gesendet.",
    notFound,
  });

const textParam = z.string().trim().min(1).max(10_000).describe("Text ohne Markdown, Zeilenumbrüche und Links bleiben. Erwähnungen mit @ lösen nichts aus");

const sendTools: ToolDefinition[] = [
  {
    name: "teams_send_message",
    actionId: "messages.send",
    title: "Teams: Nachricht senden",
    description: "Sendet eine neue Nachricht in einen freigegebenen Teams-Kanal. Sie ist sofort für alle im Kanal sichtbar und wird mit der Person gekennzeichnet.",
    objectParam: "channel",
    inputSchema: { channel: channelParam, text: textParam },
    async run(ctx, input, target) {
      const { object, path } = channelOf(target);
      const message = await send(ctx, path, String(input.text));
      return [{ id: `message:${message.id}`, logRef: `message:${message.id}`, title: "Nachricht", url: message.webUrl, text: `Nachricht in ${object.name} gesendet.` }];
    },
  },
  {
    name: "teams_reply",
    actionId: "messages.reply",
    title: "Teams: Auf Nachricht antworten",
    description: "Antwortet auf eine Nachricht in einem freigegebenen Teams-Kanal. Die Antwort ist sofort für alle im Kanal sichtbar und wird mit der Person gekennzeichnet.",
    objectParam: "channel",
    inputSchema: {
      channel: channelParam,
      message: z
        .string()
        .trim()
        .regex(/^(message:)?[A-Za-z0-9_-]{1,100}$/, "Kennung der Nachricht wie bei teams_read_messages")
        .describe('Kennung der Nachricht wie bei teams_read_messages, z.B. "message:1766480000000"'),
      text: textParam,
    },
    async run(ctx, input, target) {
      const { object, path } = channelOf(target);
      const id = String(input.message).replace(/^message:/, "");
      const reply = await send(ctx, `${path}/${encodeURIComponent(id)}/replies`, String(input.text), `Nicht gefunden: Nachricht ${id} in ${object.name}.`);
      return [{ id: `message:${reply.id}`, logRef: `message:${reply.id}`, title: "Antwort", url: reply.webUrl, text: `Antwort in ${object.name} gesendet.` }];
    },
  },
];

export const teamsConnector: Connector = {
  kind: "teams",
  label: "Microsoft Teams",
  actions: [
    { id: "channels.list", label: "Kanäle auflisten", level: "read" },
    { id: "messages.read", label: "Nachrichten lesen", level: "read" },
    { id: "messages.send", label: "Nachricht senden", level: "execute" },
    { id: "messages.reply", label: "Auf Nachricht antworten", level: "execute" },
  ],
  tools: [...tools, ...sendTools],
  healthCheck,
  listObjects,
  oauth: {
    authorizeUrl: (config) => `https://login.microsoftonline.com/${encodeURIComponent(String(config.tenant ?? "organizations"))}/oauth2/v2.0/authorize`,
    tokenUrl: (config) => `https://login.microsoftonline.com/${encodeURIComponent(String(config.tenant ?? "organizations"))}/oauth2/v2.0/token`,
    scopes: ["offline_access", "User.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All"],
    writeScopes: { level: "execute", scopes: [SEND_SCOPE] },
    authorizeParams: { response_mode: "query" },
    clientAuth: "body",
    pkce: true,
    async describe(fetcher, accessToken) {
      const response = await fetcher(`${GRAPH}/me`, { headers: { authorization: `Bearer ${accessToken}` } }).catch(() => null);
      const me = response?.ok ? ((await response.json()) as { userPrincipalName?: string; displayName?: string }) : {};
      return { account: me.userPrincipalName ?? me.displayName ?? "Microsoft" };
    },
  },
};
