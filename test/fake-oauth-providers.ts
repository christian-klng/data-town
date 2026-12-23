import { createHash } from "node:crypto";

/**
 * Nachgebaute Anbieter für M10 als fetch-Funktion: Notion, Miro und Microsoft (Anmeldung und Graph). Jeder Anbieter
 * stellt Tokens aus, erneuert sie mit dem Refresh-Token (das alte gilt danach nicht mehr) und lässt sich widerrufen.
 * Anfragen an andere Adressen gehen ans echte fetch (der Testserver selbst).
 */

export const CLIENT = { id: "client-123", secret: "geheimes-client-secret" };

interface Grant {
  access: string;
  refresh: string;
}

class TokenStore {
  grants: Grant[] = [];
  refreshes = 0;
  revoked = false;
  private counter = 0;
  issue(prefix: string): Grant {
    this.counter += 1;
    const grant = { access: `${prefix}-access-${this.counter}`, refresh: `${prefix}-refresh-${this.counter}` };
    this.grants.push(grant);
    return grant;
  }
  valid(access: string | null): boolean {
    return !this.revoked && this.grants.some((grant) => grant.access === access);
  }
  /** Rotierend: Das alte Refresh-Token gilt nur einmal. */
  refresh(token: string, prefix: string): Grant | null {
    const index = this.grants.findIndex((grant) => grant.refresh === token);
    if (this.revoked || index < 0) return null;
    this.grants.splice(index, 1);
    this.refreshes += 1;
    return this.issue(prefix);
  }
}

export interface NotionItem {
  object: "page" | "database";
  id: string;
  title: string;
  parent: { type: "workspace" } | { type: "page_id"; page_id: string } | { type: "database_id"; database_id: string };
  blocks?: { type: string; text?: string; title?: string }[];
  properties?: Record<string, string>;
  /** Nur bei Datenbanken: Aufbau, wie Notion ihn liefert. */
  schema?: Record<string, { type: string; [key: string]: unknown }>;
}

interface MiroItem {
  id: string;
  type: string;
  data: Record<string, string>;
  parent?: { id: string };
  position?: { x: number; y: number };
  geometry?: { width?: number; height?: number };
}

export interface FakeProviders {
  fetch: typeof fetch;
  requests: string[];
  /** `canInsert`: Fähigkeit „Inhalte einfügen“. `writes`: Inhalt jeder Schreibanfrage. */
  notion: { tokens: TokenStore; items: NotionItem[]; canInsert: boolean; writes: { method: string; path: string; body: Record<string, unknown> }[] };
  miro: { tokens: TokenStore; scopes: string[]; writes: { path: string; body: unknown }[]; boards: { id: string; name: string; project?: string; items: MiroItem[] }[] };
  microsoft: {
    tokens: TokenStore;
    /** Code-Challenge aus der Anmeldeseite, damit der Token-Endpunkt den Verifier prüfen kann. */
    challenge: string | null;
    tenants: string[];
    consent: boolean;
    /** Scopes der letzten Anmeldung. Eine Erneuerung darf nicht mehr verlangen. */
    granted: string[];
    sent: { path: string; html: string }[];
    teams: { id: string; displayName: string; channels: { id: string; displayName: string; messages: { id: string; author: string; html: string }[] }[] }[];
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bearer = (init?: RequestInit) => new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null;

function readBody(init?: RequestInit): Record<string, string> {
  const raw = typeof init?.body === "string" ? init.body : "";
  const type = new Headers(init?.headers).get("content-type") ?? "";
  return type.includes("json") ? (JSON.parse(raw || "{}") as Record<string, string>) : Object.fromEntries(new URLSearchParams(raw));
}

function richText(text: string) {
  return [{ plain_text: text }];
}

export function startFakeProviders(): FakeProviders {
  const requests: string[] = [];
  const fake: FakeProviders = {
    fetch: undefined as unknown as typeof fetch,
    requests,
    notion: { tokens: new TokenStore(), items: [], canInsert: true, writes: [] },
    miro: { tokens: new TokenStore(), scopes: ["boards:read"], writes: [], boards: [] },
    microsoft: { tokens: new TokenStore(), challenge: null, tenants: [], consent: true, granted: [], sent: [], teams: [] },
  };

  const notionItem = (item: NotionItem) =>
    item.object === "database"
      ? { object: "database", id: item.id, url: `https://notion.so/${item.id}`, parent: item.parent, title: richText(item.title), properties: item.schema ?? {} }
      : {
          object: "page",
          id: item.id,
          url: `https://notion.so/${item.id}`,
          parent: item.parent,
          properties: {
            Name: { type: "title", title: richText(item.title) },
            ...Object.fromEntries(Object.entries(item.properties ?? {}).map(([key, value]) => [key, { type: "rich_text", rich_text: richText(value) }])),
          },
        };

  async function notion(url: URL, init?: RequestInit): Promise<Response> {
    const path = url.pathname;
    if (path === "/v1/oauth/token") {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth !== `Basic ${Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString("base64")}`) return json({ error: "invalid_client" }, 401);
      const body = readBody(init);
      if (body.grant_type === "authorization_code") {
        if (body.code !== "notion-code") return json({ error: "invalid_grant" }, 400);
        const grant = fake.notion.tokens.issue("notion");
        return json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3600, workspace_name: "Firma Wiki", workspace_id: "ws-1", bot_id: "bot-1" });
      }
      const grant = fake.notion.tokens.refresh(body.refresh_token ?? "", "notion");
      return grant ? json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3600 }) : json({ error: "invalid_grant" }, 400);
    }
    if (!fake.notion.tokens.valid(bearer(init))) return json({ object: "error", code: "unauthorized" }, 401);
    if (new Headers(init?.headers).get("notion-version") !== "2022-06-28") return json({ code: "missing_version" }, 400);
    if (path === "/v1/users/me") return json({ name: "Data Town", bot: { workspace_name: "Firma Wiki" } });
    if (path === "/v1/search") {
      const query = (readBody(init).query ?? "").toLowerCase();
      const results = fake.notion.items.filter((item) => item.title.toLowerCase().includes(query)).map(notionItem);
      return json({ results, has_more: false, next_cursor: null });
    }
    const appendTo = init?.method === "PATCH" ? path.match(/^\/v1\/blocks\/([^/]+)\/children$/) : null;
    if ((init?.method === "POST" && path === "/v1/pages") || appendTo) {
      if (!fake.notion.canInsert) return json({ code: "restricted_resource" }, 403);
      const body = JSON.parse(String(init!.body)) as { parent?: NotionItem["parent"]; properties?: Record<string, { title?: { text: { content: string } }[] }>; children: { type: string; [key: string]: unknown }[] };
      fake.notion.writes.push({ method: init!.method!, path, body });
      if (body.children.length > 100) return json({ code: "validation_error" }, 400);
      const blocks = body.children.map((block) => ({
        type: block.type,
        text: ((block[block.type] as { rich_text?: { text: { content: string } }[] }).rich_text ?? []).map((part) => part.text.content).join(""),
      }));
      if (appendTo) {
        const item = fake.notion.items.find((entry) => entry.id === appendTo[1]);
        if (!item) return json({ code: "object_not_found" }, 404);
        (item.blocks ??= []).push(...blocks);
        return json({ results: [], has_more: false, next_cursor: null });
      }
      const title = Object.values(body.properties!).find((property) => property.title)!.title!.map((part) => part.text.content).join("");
      const parent = body.parent as Record<string, string>;
      const item: NotionItem = {
        object: "page",
        id: `2222bbbb-0000-0000-0000-${String(fake.notion.writes.length).padStart(12, "0")}`,
        title,
        parent: parent.database_id ? { type: "database_id", database_id: parent.database_id } : { type: "page_id", page_id: parent.page_id! },
        blocks,
      };
      fake.notion.items.push(item);
      return json(notionItem(item));
    }
    const database = path.match(/^\/v1\/databases\/([^/]+)$/);
    if (database) {
      const item = fake.notion.items.find((entry) => entry.id === database[1] && entry.object === "database");
      return item ? json(notionItem(item)) : json({ code: "object_not_found" }, 404);
    }
    const page = path.match(/^\/v1\/pages\/([^/]+)$/);
    if (page) {
      const item = fake.notion.items.find((entry) => entry.id === decodeURIComponent(page[1]!) && entry.object === "page");
      return item ? json(notionItem(item)) : json({ code: "object_not_found" }, 404);
    }
    const children = path.match(/^\/v1\/blocks\/([^/]+)\/children$/);
    if (children) {
      const item = fake.notion.items.find((entry) => entry.id === children[1]);
      const results = (item?.blocks ?? []).map((block, index) =>
        block.type === "child_page"
          ? { id: `${item!.id}-b${index}`, type: "child_page", has_children: true, child_page: { title: block.title } }
          : { id: `${item!.id}-b${index}`, type: block.type, has_children: false, [block.type]: { rich_text: richText(block.text ?? "") } },
      );
      return json({ results, has_more: false, next_cursor: null });
    }
    const query = path.match(/^\/v1\/databases\/([^/]+)\/query$/);
    if (query) {
      const rows = fake.notion.items.filter((entry) => entry.parent.type === "database_id" && entry.parent.database_id === query[1]);
      return json({ results: rows.map(notionItem), has_more: false, next_cursor: null });
    }
    return json({ code: "not_found" }, 404);
  }

  async function miro(url: URL, init?: RequestInit): Promise<Response> {
    const path = url.pathname;
    if (path === "/v1/oauth/token") {
      const body = readBody(init);
      if (body.client_id !== CLIENT.id || body.client_secret !== CLIENT.secret) return json({ error: "invalid_client" }, 401);
      if (body.grant_type === "authorization_code") {
        if (body.code !== "miro-code") return json({ error: "invalid_grant" }, 400);
        const grant = fake.miro.tokens.issue("miro");
        return json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3599, team_id: "team-1" });
      }
      const grant = fake.miro.tokens.refresh(body.refresh_token ?? "", "miro");
      return grant ? json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3599 }) : json({ error: "invalid_grant" }, 400);
    }
    if (!fake.miro.tokens.valid(bearer(init))) return json({ status: 401 }, 401);
    if (path === "/v1/oauth-token") return json({ team: { id: "team-1", name: "Design-Team" }, user: { name: "Anna" }, scopes: fake.miro.scopes });
    if (path === "/v2/boards") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return json({ data: fake.miro.boards.slice(offset, offset + 50).map((board) => ({ id: board.id, name: board.name, viewLink: `https://miro.com/app/board/${board.id}`, ...(board.project ? { project: { id: board.project } } : {}) })), total: fake.miro.boards.length });
    }
    const create = init?.method === "POST" ? path.match(/^\/v2\/boards\/([^/]+)\/(items\/bulk|texts|frames)$/) : null;
    if (create) {
      if (!fake.miro.scopes.includes("boards:write")) return json({ status: 403 }, 403);
      const board = fake.miro.boards.find((entry) => entry.id === decodeURIComponent(create[1]!));
      if (!board) return json({ status: 404 }, 404);
      const body = JSON.parse(String(init!.body)) as MiroItem | MiroItem[];
      fake.miro.writes.push({ path, body });
      if (Array.isArray(body) && body.length > 20) return json({ status: 400 }, 400);
      const added = (Array.isArray(body) ? body : [{ ...body, type: create[2] === "texts" ? "text" : "frame" }]).map((item, index) => ({
        ...item,
        id: `neu-${fake.miro.writes.length}-${index}`,
      }));
      board.items.push(...added);
      return json(Array.isArray(body) ? { data: added } : added[0], 201);
    }
    const items = path.match(/^\/v2\/boards\/([^/]+)\/items$/);
    if (items) {
      const board = fake.miro.boards.find((entry) => entry.id === decodeURIComponent(items[1]!));
      return board ? json({ data: board.items }) : json({ status: 404 }, 404);
    }
    return json({ status: 404 }, 404);
  }

  async function microsoft(url: URL, init?: RequestInit): Promise<Response> {
    const login = url.pathname.match(/^\/([^/]+)\/oauth2\/v2\.0\/token$/);
    if (url.hostname === "login.microsoftonline.com" && login) {
      fake.microsoft.tenants.push(login[1]!);
      const body = readBody(init);
      if (body.client_id !== CLIENT.id || body.client_secret !== CLIENT.secret) return json({ error: "invalid_client" }, 401);
      if (body.grant_type === "authorization_code") {
        const verifierOk = fake.microsoft.challenge === createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
        if (body.code !== "ms-code" || !verifierOk) return json({ error: "invalid_grant", error_description: "PKCE" }, 400);
        const grant = fake.microsoft.tokens.issue("ms");
        return json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3600 });
      }
      if ((body.scope ?? "").split(" ").some((scope) => !fake.microsoft.granted.includes(scope))) {
        return json({ error: "invalid_grant", error_description: "scope" }, 400);
      }
      const grant = fake.microsoft.tokens.refresh(body.refresh_token ?? "", "ms");
      return grant ? json({ access_token: grant.access, refresh_token: grant.refresh, expires_in: 3600 }) : json({ error: "invalid_grant" }, 400);
    }
    if (!fake.microsoft.tokens.valid(bearer(init))) return json({ error: { code: "InvalidAuthenticationToken" } }, 401);
    const path = url.pathname.replace(/^\/v1\.0/, "");
    if (path === "/me") return json({ displayName: "Anna Admin", userPrincipalName: "anna@firma.test" });
    if (path === "/me/joinedTeams") return json({ value: fake.microsoft.teams.map((team) => ({ id: team.id, displayName: team.displayName })) });
    const channels = path.match(/^\/teams\/([^/]+)\/channels$/);
    if (channels) {
      const team = fake.microsoft.teams.find((entry) => entry.id === decodeURIComponent(channels[1]!));
      return json({ value: (team?.channels ?? []).map((channel) => ({ id: channel.id, displayName: channel.displayName })) });
    }
    const post = init?.method === "POST" ? path.match(/^\/teams\/([^/]+)\/channels\/([^/]+)\/messages(?:\/([^/]+)\/replies)?$/) : null;
    if (post) {
      if (!fake.microsoft.granted.includes("ChannelMessage.Send")) return json({ error: { code: "Forbidden" } }, 403);
      const channel = fake.microsoft.teams.flatMap((team) => team.channels).find((entry) => entry.id === decodeURIComponent(post[2]!));
      if (post[3] && !channel?.messages.some((message) => message.id === post[3])) return json({ error: { code: "NotFound" } }, 404);
      const html = (JSON.parse(String(init!.body)) as { body: { content: string } }).body.content;
      fake.microsoft.sent.push({ path, html });
      const id = `gesendet-${fake.microsoft.sent.length}`;
      if (!post[3]) channel!.messages.unshift({ id, author: "Anna Admin", html });
      return json({ id, webUrl: `https://teams.microsoft.com/l/message/${id}` }, 201);
    }
    const messages = path.match(/^\/teams\/([^/]+)\/channels\/([^/]+)\/messages$/);
    if (messages) {
      if (!fake.microsoft.consent) return json({ error: { code: "Forbidden" } }, 403);
      const team = fake.microsoft.teams.find((entry) => entry.id === decodeURIComponent(messages[1]!));
      const channel = team?.channels.find((entry) => entry.id === decodeURIComponent(messages[2]!));
      return json({
        value: (channel?.messages ?? []).map((message) => ({
          id: message.id,
          messageType: "message",
          createdDateTime: "2026-12-18T09:00:00Z",
          from: { user: { displayName: message.author } },
          body: { contentType: "html", content: message.html },
        })),
      });
    }
    return json({ error: { code: "NotFound" } }, 404);
  }

  fake.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "api.notion.com") {
      requests.push(`notion ${url.pathname}`);
      return notion(url, init);
    }
    if (url.hostname === "api.miro.com") {
      requests.push(`miro ${url.pathname}`);
      return miro(url, init);
    }
    if (url.hostname === "login.microsoftonline.com" || url.hostname === "graph.microsoft.com") {
      requests.push(`microsoft ${url.pathname}`);
      return microsoft(url, init);
    }
    return fetch(input, init);
  }) as typeof fetch;
  return fake;
}
