import { z } from "zod";
import { bearerJson, htmlToText, nameSegment, TOKEN_CHECK, uniqueName } from "../http.js";
import { UserFacingError, type Connector, type ConnectorContext, type DiscoveredObject, type HealthCheck, type SourceObject, type ToolDefinition } from "../types.js";

/**
 * MS-Teams-Connector über Microsoft Graph (KONZEPT.md, Abschnitt 5, „OAuth-Quellen“), Zugangsmuster B: eine eigene
 * Entra-App des Kunden, einmal per OAuth mit einem Konto angemeldet. Das Konto sieht die Teams, in denen es Mitglied ist.
 * Objekte: Teams mit ihren Kanälen. Stufen: nur 👁 (Kanäle auflisten, Nachrichten eines Kanals lesen).
 * Zum Lesen von Kanalnachrichten muss ein Admin des Tenants der App zustimmen (ChannelMessage.Read.All).
 */

const GRAPH = "https://graph.microsoft.com/v1.0";
const MAX_TEAMS = 200;
const CONSENT_HINT =
  "Microsoft verweigert das Lesen der Nachrichten. Ein Admin des Microsoft-Tenants muss der App die Berechtigung ChannelMessage.Read.All erteilen.";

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
    return [{ id: "access", label: "Zugang", status: "green", message: `Angemeldet als ${me.userPrincipalName ?? me.displayName ?? "?"}.` }, TOKEN_CHECK];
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
      channel: z.string().min(1).max(500).describe('Kanal wie in teams_list_channels, z.B. "Vertrieb/Allgemein"'),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async run(ctx, input, target) {
      const object = (target as { object: SourceObject }).object;
      const meta = object.metadata as TeamMeta;
      if (object.kind !== "channel" || !meta.channelId) {
        throw new UserFacingError(`${object.name} ist ein Team, kein Kanal. Bitte einen Kanal angeben, z.B. "${object.name}/Allgemein".`);
      }
      const top = Number(input.limit ?? 20);
      const result = await graph<GraphList<Message>>(
        ctx,
        `/teams/${encodeURIComponent(meta.teamId)}/channels/${encodeURIComponent(meta.channelId)}/messages?$top=${top}`,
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

export const teamsConnector: Connector = {
  kind: "teams",
  label: "Microsoft Teams",
  maxAccessLevel: "read",
  actions: [
    { id: "channels.list", label: "Kanäle auflisten", level: "read" },
    { id: "messages.read", label: "Nachrichten lesen", level: "read" },
  ],
  tools,
  healthCheck,
  listObjects,
  oauth: {
    authorizeUrl: (config) => `https://login.microsoftonline.com/${encodeURIComponent(String(config.tenant ?? "organizations"))}/oauth2/v2.0/authorize`,
    tokenUrl: (config) => `https://login.microsoftonline.com/${encodeURIComponent(String(config.tenant ?? "organizations"))}/oauth2/v2.0/token`,
    scopes: ["offline_access", "User.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All"],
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
