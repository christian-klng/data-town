import { createSign } from "node:crypto";
import { AccessError, UserFacingError, type ActionLevel, type ConnectorContext } from "../types.js";

/**
 * Schmaler Zugang zur GitHub-REST-API über eine GitHub App (Zugangsmuster B, technisches Konto).
 * Ohne zusätzliche Bibliothek: Die App meldet sich mit einem selbst signierten JWT an und holt pro Installation
 * kurzlebige Tokens, die das Zugangs-Modul zwischenspeichert.
 */

export const DEFAULT_API_URL = "https://api.github.com";

export type Permissions = Record<string, "read" | "write">;

/** Was die App für 👁 Lesen braucht. Mehr Rechte meldet die Gesundheitsprüfung. */
export const READ_PERMISSIONS: Permissions = {
  metadata: "read",
  contents: "read",
  issues: "read",
  pull_requests: "read",
};

/** Was die App für ✏️ und ⚡ braucht (Issues, Kommentare, Branches, Pull Requests, Mergen). */
export const WRITE_PERMISSIONS: Permissions = {
  metadata: "read",
  contents: "write",
  issues: "write",
  pull_requests: "write",
};

/** Rechte der App je nach Einstellung der Quelle. */
export function permissionsFor(level: ActionLevel): Permissions {
  return level === "read" ? READ_PERMISSIONS : WRITE_PERMISSIONS;
}

export interface GitHubCredentials {
  appId: string;
  privateKey: string;
}

export interface GitHubConfig {
  appId?: string;
  slug?: string;
  htmlUrl?: string;
  owner?: string;
  apiUrl?: string;
}

export interface Installation {
  id: number;
  account: { login: string; type: string } | null;
  repository_selection: "all" | "selected";
  permissions: Record<string, string>;
  suspended_at: string | null;
}

/** JWT für die App selbst (RS256), 9 Minuten gültig. GitHub erlaubt höchstens 10. */
export function appJwt(appId: string, privateKey: string, nowMs = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`;
  let signature: string;
  try {
    signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url");
  } catch {
    throw new AccessError("Der private Schlüssel der GitHub App ist ungültig.");
  }
  return `${unsigned}.${signature}`;
}

/**
 * Anmeldung einer Anfrage. Mit `write` holt die App ein Token mit genau diesen Rechten und nur für dieses eine Repo,
 * sonst ein Token, das nur lesen kann.
 */
export type Auth = "app" | "none" | { installationId: number; write?: { repositoryId: number; permissions: Permissions } };

export interface GitHubResponse<T> {
  status: number;
  data: T;
}

export class GitHubHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class GitHubApi {
  constructor(private readonly ctx: ConnectorContext) {}

  get apiUrl(): string {
    return ((this.ctx.source.config as GitHubConfig).apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  }

  async request<T>(
    path: string,
    options: { auth: Auth; method?: string; body?: unknown; query?: Record<string, string | number | undefined> },
  ): Promise<GitHubResponse<T>> {
    const writing = typeof options.auth === "object" && options.auth.write !== undefined;
    const url = new URL(this.apiUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "data-town",
    };
    if (options.auth === "app") headers.authorization = `Bearer ${await this.jwt()}`;
    else if (options.auth !== "none") headers.authorization = `Bearer ${await this.installationToken(options.auth)}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";

    let response: Response;
    try {
      response = await this.ctx.fetch(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new Error(`GitHub ist nicht erreichbar (${error instanceof Error ? error.message : String(error)}).`, {
        cause: error,
      });
    }
    const data = (response.status === 204 ? null : await response.json().catch(() => null)) as T;
    if (response.ok) return { status: response.status, data };

    const message = (data as { message?: string } | null)?.message ?? `HTTP ${response.status}`;
    if (response.status === 401) throw new AccessError(`GitHub lehnt den Zugang ab: ${message}`);
    if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
      throw new UserFacingError("Das Abfrage-Limit von GitHub ist erreicht. Bitte später erneut versuchen.");
    }
    // Beim Schreiben sind Ablehnungen fachlich (geschützter Branch, Konflikt, nicht mergebar), kein Zugangsfehler.
    if (writing && [403, 405, 409, 422].includes(response.status)) {
      throw new UserFacingError(`GitHub lehnt ab: ${message}`);
    }
    if (response.status === 403) throw new AccessError(`GitHub verweigert den Zugriff: ${message}`);
    if (response.status === 404) throw new UserFacingError("Nicht gefunden.");
    throw new GitHubHttpError(response.status, `GitHub meldet einen Fehler: ${message}`);
  }

  private async jwt(): Promise<string> {
    const credentials = await this.ctx.credentials.get<GitHubCredentials>();
    return appJwt(credentials.appId, credentials.privateKey);
  }

  /**
   * Token für eine Installation.
   * - Lesen: beschränkt auf Leserechte. Hat die App weniger Rechte, gibt GitHub 422 zurück; dann gilt das Token mit
   *   den Rechten der Installation (die Prüfung meldet das).
   * - Schreiben: genau die nötigen Rechte und nur für ein Repo. Hat die App sie nicht, wird abgelehnt.
   */
  private installationToken(auth: { installationId: number; write?: { repositoryId: number; permissions: Permissions } }): Promise<string> {
    const { installationId, write } = auth;
    if (write) {
      const permissionKey = Object.entries(write.permissions)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, level]) => `${name}=${level}`)
        .join(",");
      return this.ctx.credentials.cached(`installation:${installationId}:repo:${write.repositoryId}:${permissionKey}`, async () => {
        const path = `/app/installations/${installationId}/access_tokens`;
        try {
          const result = await this.request<{ token: string; expires_at: string }>(path, {
            auth: "app",
            method: "POST",
            body: { repository_ids: [write.repositoryId], permissions: write.permissions },
          });
          return { value: result.data.token, expiresAt: new Date(result.data.expires_at) };
        } catch (error) {
          if (error instanceof GitHubHttpError && error.status === 422) {
            throw new UserFacingError(
              "Die GitHub App hat dafür keine Schreibrechte. Ein Admin muss die Rechte der App bei GitHub erweitern und die Installation bestätigen.",
            );
          }
          throw error;
        }
      });
    }
    return this.ctx.credentials.cached(`installation:${installationId}`, async () => {
      const path = `/app/installations/${installationId}/access_tokens`;
      let result: GitHubResponse<{ token: string; expires_at: string }>;
      try {
        result = await this.request(path, { auth: "app", method: "POST", body: { permissions: READ_PERMISSIONS } });
      } catch (error) {
        if (!(error instanceof GitHubHttpError && error.status === 422)) throw error;
        result = await this.request(path, { auth: "app", method: "POST" });
      }
      return { value: result.data.token, expiresAt: new Date(result.data.expires_at) };
    });
  }

  async installations(): Promise<Installation[]> {
    return this.paginate<Installation>("/app/installations", "app");
  }

  /** Alle Seiten einer Liste, höchstens maxPages × 100 Einträge. */
  async paginate<T>(
    path: string,
    auth: Auth,
    options: { pick?: (data: unknown) => T[]; maxPages?: number; query?: Record<string, string | number | undefined> } = {},
  ): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= (options.maxPages ?? 10); page++) {
      const { data } = await this.request<unknown>(path, { auth, query: { ...options.query, per_page: 100, page } });
      const batch = options.pick ? options.pick(data) : (data as T[]);
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }
}
