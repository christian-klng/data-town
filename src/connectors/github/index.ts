import { z } from "zod";
import {
  AccessError,
  UserFacingError,
  type Change,
  type Connector,
  type ConnectorContext,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { GitHubApi, REQUIRED_PERMISSIONS } from "./api.js";

/**
 * GitHub-Connector (tief): Objekte sind Repos. In M2 nur 👁 Lesen.
 * Zugang: GitHub App, in einer Organisation oder einem persönlichen Konto installiert, Repos einzeln ausgewählt.
 */

const MAX_TEXT = 100_000;

interface RepoMetadata {
  installationId: number;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  archived: boolean;
  htmlUrl: string;
  [key: string]: unknown;
}

interface GhRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  description: string | null;
  archived: boolean;
  html_url: string;
  updated_at?: string;
}

interface GhUser {
  login: string;
}

interface GhIssue {
  number: number;
  title: string;
  state: string;
  body: string | null;
  user: GhUser | null;
  labels: ({ name?: string } | string)[];
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  html_url: string;
  pull_request?: unknown;
}

interface GhPull extends GhIssue {
  draft?: boolean;
  merged_at: string | null;
  head: { ref: string };
  base: { ref: string };
  additions?: number;
  deletions?: number;
  changed_files?: number;
}

interface GhComment {
  user: GhUser | null;
  body: string | null;
  created_at: string;
}

interface GhContent {
  type: "file" | "dir" | "symlink" | "submodule";
  name: string;
  path: string;
  size: number;
  encoding?: string;
  content?: string;
  html_url: string | null;
}

function repoOf(object: SourceObject): { fullName: string; meta: RepoMetadata } {
  return { fullName: object.name, meta: object.metadata as RepoMetadata };
}

function single(target: ToolTarget): SourceObject {
  if (!("object" in target)) throw new Error("Werkzeug erwartet ein Repo.");
  return target.object;
}

function auth(object: SourceObject) {
  return { installationId: repoOf(object).meta.installationId };
}

function encodePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function truncate(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n[… gekürzt, ${text.length} Zeichen insgesamt]` : text;
}

function date(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : "–";
}

function labels(issue: GhIssue): string {
  return issue.labels.map((label) => (typeof label === "string" ? label : label.name ?? "")).filter(Boolean).join(", ");
}

function issueHeader(issue: GhIssue, kind: "Issue" | "Pull Request"): string {
  const lines = [
    `${kind} #${issue.number}: ${issue.title}`,
    `Status: ${issue.state === "open" ? "offen" : "geschlossen"} · Autor: ${issue.user?.login ?? "–"} · erstellt ${date(issue.created_at)} · aktualisiert ${date(issue.updated_at)}`,
  ];
  const labelText = labels(issue);
  if (labelText) lines.push(`Labels: ${labelText}`);
  return lines.join("\n");
}

function commentsText(comments: GhComment[]): string {
  if (comments.length === 0) return "";
  const parts = comments.map((comment) => `[${comment.user?.login ?? "–"}, ${date(comment.created_at)}]\n${comment.body ?? ""}`);
  return `\n\n--- Kommentare (${comments.length}) ---\n\n${parts.join("\n\n")}`;
}

const repoParam = z.string().min(1).max(200).describe('Repo als "besitzer/name", z.B. "firma/website".');
const stateParam = z.enum(["open", "closed", "all"]).default("open").describe("open, closed oder all");
const limitParam = z.number().int().min(1).max(100).default(30).describe("Höchstzahl der Ergebnisse (1–100)");
const numberParam = z.number().int().min(1).describe("Nummer");

const tools: ToolDefinition[] = [
  {
    name: "github_list_repos",
    actionId: "repos.list",
    title: "GitHub: Repos auflisten",
    description: "Listet die GitHub-Repos auf, die für diesen Zugang freigegeben sind.",
    inputSchema: {},
    async run(_ctx, _input, target) {
      const objects = "objects" in target ? target.objects : [target.object];
      return objects.map((object) => {
        const { meta } = repoOf(object);
        return {
          id: `repo:${object.name}`,
          title: object.name,
          objectExternalId: object.externalId,
          url: meta.htmlUrl,
          text: [
            object.name,
            meta.description ? `Beschreibung: ${meta.description}` : null,
            `Standard-Branch: ${meta.defaultBranch}`,
            `Sichtbarkeit bei GitHub: ${meta.private ? "privat" : "öffentlich"}${meta.archived ? " · archiviert" : ""}`,
          ]
            .filter(Boolean)
            .join("\n"),
        };
      });
    },
  },
  {
    name: "github_list_files",
    actionId: "code.read",
    title: "GitHub: Dateien auflisten",
    description: "Listet Dateien und Ordner in einem Verzeichnis eines freigegebenen Repos.",
    objectParam: "repo",
    inputSchema: {
      repo: repoParam,
      path: z.string().max(1000).default("").describe("Verzeichnis, leer für die oberste Ebene"),
      ref: z.string().max(250).optional().describe("Branch, Tag oder Commit; ohne Angabe der Standard-Branch"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const path = String(input.path ?? "");
      const { data } = await new GitHubApi(ctx).request<GhContent[] | GhContent>(
        `/repos/${fullName}/contents/${encodePath(path)}`,
        { auth: auth(object), query: { ref: input.ref as string | undefined } },
      );
      if (!Array.isArray(data)) {
        throw new UserFacingError(`"${path}" ist eine Datei. Zum Lesen github_read_file verwenden.`);
      }
      const lines = data
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1))
        .map((entry) => (entry.type === "dir" ? `📁 ${entry.path}/` : `📄 ${entry.path} (${entry.size} Bytes)`));
      return [{ id: `dir:${path || "/"}`, title: `${fullName}/${path}`, text: lines.join("\n") || "(leer)" }];
    },
  },
  {
    name: "github_read_file",
    actionId: "code.read",
    title: "GitHub: Datei lesen",
    description: "Liest eine Textdatei aus einem freigegebenen Repo.",
    objectParam: "repo",
    inputSchema: {
      repo: repoParam,
      path: z.string().min(1).max(1000).describe("Pfad der Datei, z.B. src/index.ts"),
      ref: z.string().max(250).optional().describe("Branch, Tag oder Commit; ohne Angabe der Standard-Branch"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName, meta } = repoOf(object);
      const path = String(input.path);
      const { data } = await new GitHubApi(ctx).request<GhContent[] | GhContent>(
        `/repos/${fullName}/contents/${encodePath(path)}`,
        { auth: auth(object), query: { ref: input.ref as string | undefined } },
      );
      if (Array.isArray(data) || data.type !== "file") {
        throw new UserFacingError(`"${path}" ist keine Datei. Zum Auflisten github_list_files verwenden.`);
      }
      let text: string;
      if (data.encoding === "base64" && data.content !== undefined) {
        const bytes = Buffer.from(data.content, "base64");
        text = bytes.includes(0) ? "(Binärdatei, Inhalt wird nicht angezeigt)" : truncate(bytes.toString("utf8"));
      } else {
        text = "(Datei zu groß für die Anzeige)";
      }
      const ref = (input.ref as string | undefined) ?? meta.defaultBranch;
      return [{ id: `file:${path}@${ref}`, title: path, url: data.html_url ?? undefined, text }];
    },
  },
  {
    name: "github_list_issues",
    actionId: "issues.read",
    title: "GitHub: Issues auflisten",
    description: "Listet Issues eines freigegebenen Repos, neueste Änderungen zuerst (ohne Pull Requests).",
    objectParam: "repo",
    inputSchema: { repo: repoParam, state: stateParam, limit: limitParam },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const limit = Number(input.limit ?? 30);
      const { data } = await new GitHubApi(ctx).request<GhIssue[]>(`/repos/${fullName}/issues`, {
        auth: auth(object),
        query: { state: String(input.state ?? "open"), sort: "updated", per_page: 100 },
      });
      return data
        .filter((issue) => !issue.pull_request)
        .slice(0, limit)
        .map((issue) => ({
          id: `issue#${issue.number}`,
          title: issue.title,
          url: issue.html_url,
          updatedAt: issue.updated_at,
          text: `${issueHeader(issue, "Issue")}\nKommentare: ${issue.comments}`,
        }));
    },
  },
  {
    name: "github_get_issue",
    actionId: "issues.read",
    title: "GitHub: Issue lesen",
    description: "Liest ein Issue mit Beschreibung und Kommentaren.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, number: numberParam },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const api = new GitHubApi(ctx);
      const { data: issue } = await api.request<GhIssue>(`/repos/${fullName}/issues/${Number(input.number)}`, {
        auth: auth(object),
      });
      if (issue.pull_request) {
        throw new UserFacingError(`#${issue.number} ist ein Pull Request. Zum Lesen github_get_pull_request verwenden.`);
      }
      const comments = issue.comments
        ? await api.paginate<GhComment>(`/repos/${fullName}/issues/${issue.number}/comments`, auth(object), { maxPages: 3 })
        : [];
      return [
        {
          id: `issue#${issue.number}`,
          title: issue.title,
          url: issue.html_url,
          updatedAt: issue.updated_at,
          text: truncate(`${issueHeader(issue, "Issue")}\n\n${issue.body ?? ""}${commentsText(comments)}`),
        },
      ];
    },
  },
  {
    name: "github_list_pull_requests",
    actionId: "issues.read",
    title: "GitHub: Pull Requests auflisten",
    description: "Listet Pull Requests eines freigegebenen Repos, neueste Änderungen zuerst.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, state: stateParam, limit: limitParam },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const { data } = await new GitHubApi(ctx).request<GhPull[]>(`/repos/${fullName}/pulls`, {
        auth: auth(object),
        query: { state: String(input.state ?? "open"), sort: "updated", direction: "desc", per_page: Number(input.limit ?? 30) },
      });
      return data.map((pull) => ({
        id: `pr#${pull.number}`,
        title: pull.title,
        url: pull.html_url,
        updatedAt: pull.updated_at,
        text: `${issueHeader(pull, "Pull Request")}\n${pull.head.ref} → ${pull.base.ref}${pull.merged_at ? ` · gemergt ${date(pull.merged_at)}` : ""}${pull.draft ? " · Entwurf" : ""}`,
      }));
    },
  },
  {
    name: "github_get_pull_request",
    actionId: "issues.read",
    title: "GitHub: Pull Request lesen",
    description: "Liest einen Pull Request mit Beschreibung, Kommentaren und geänderten Dateien.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, number: numberParam },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const api = new GitHubApi(ctx);
      const number = Number(input.number);
      const { data: pull } = await api.request<GhPull>(`/repos/${fullName}/pulls/${number}`, { auth: auth(object) });
      const [comments, files] = await Promise.all([
        api.paginate<GhComment>(`/repos/${fullName}/issues/${number}/comments`, auth(object), { maxPages: 3 }),
        api.paginate<{ filename: string; status: string; additions: number; deletions: number }>(
          `/repos/${fullName}/pulls/${number}/files`,
          auth(object),
          { maxPages: 3 },
        ),
      ]);
      const fileText = files.length
        ? `\n\n--- Geänderte Dateien (${files.length}) ---\n${files.map((f) => `${f.status} ${f.filename} (+${f.additions} −${f.deletions})`).join("\n")}`
        : "";
      return [
        {
          id: `pr#${pull.number}`,
          title: pull.title,
          url: pull.html_url,
          updatedAt: pull.updated_at,
          text: truncate(
            `${issueHeader(pull, "Pull Request")}\n${pull.head.ref} → ${pull.base.ref}${pull.merged_at ? ` · gemergt ${date(pull.merged_at)}` : ""}\n\n${pull.body ?? ""}${commentsText(comments)}${fileText}`,
          ),
        },
      ];
    },
  },
];

async function healthCheck(ctx: ConnectorContext): Promise<HealthCheck[]> {
  const api = new GitHubApi(ctx);
  const checks: HealthCheck[] = [];
  try {
    await api.request("/app", { auth: "app" });
    checks.push({ id: "access", label: "Erreichbar und Zugang gültig", status: "green", message: "GitHub antwortet, die App ist angemeldet." });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({
      id: "access",
      label: error instanceof AccessError ? "Zugang gültig" : "Erreichbar",
      status: "red",
      message,
    });
    return checks;
  }

  const installations = await api.installations();
  const active = installations.filter((installation) => !installation.suspended_at);
  if (active.length === 0) {
    checks.push({
      id: "installed",
      label: "Installiert",
      status: "yellow",
      message: "Die App ist noch nirgends installiert (oder die Installation ist ausgesetzt).",
    });
    return checks;
  }
  checks.push({
    id: "installed",
    label: "Installiert",
    status: "green",
    message: `Installiert bei ${active.map((i) => i.account?.login ?? i.id).join(", ")}.`,
  });

  const extra: string[] = [];
  const missing: string[] = [];
  for (const installation of active) {
    const owner = installation.account?.login ?? String(installation.id);
    for (const [permission, level] of Object.entries(installation.permissions)) {
      const allowed = REQUIRED_PERMISSIONS[permission];
      if (!allowed || (allowed === "read" && level !== "read")) extra.push(`${owner}: ${permission} (${level})`);
    }
    for (const [permission, level] of Object.entries(REQUIRED_PERMISSIONS)) {
      if (!installation.permissions[permission]) missing.push(`${owner}: ${permission} (${level})`);
    }
  }
  if (extra.length) {
    checks.push({ id: "permissions", label: "Rechte", status: "red", message: `Mehr Rechte als vorgesehen: ${extra.join(", ")}.` });
  } else if (missing.length) {
    checks.push({ id: "permissions", label: "Rechte", status: "yellow", message: `Es fehlen Rechte: ${missing.join(", ")}.` });
  } else {
    checks.push({ id: "permissions", label: "Rechte", status: "green", message: "Nur Leserechte, wie vorgesehen." });
  }

  const all = active.filter((installation) => installation.repository_selection === "all");
  checks.push(
    all.length
      ? {
          id: "selection",
          label: "Repo-Auswahl",
          status: "yellow",
          message: `Bei ${all.map((i) => i.account?.login ?? i.id).join(", ")} sind alle Repos freigegeben. Empfohlen ist eine Auswahl.`,
        }
      : { id: "selection", label: "Repo-Auswahl", status: "green", message: "Repos sind einzeln ausgewählt." },
  );
  checks.push({ id: "expiry", label: "Ablauf", status: "green", message: "Der Schlüssel der App läuft nicht ab." });
  return checks;
}

export const githubConnector: Connector = {
  kind: "github",
  label: "GitHub",
  depth: "deep",
  actions: [
    { id: "repos.list", label: "Repos auflisten", level: "read" },
    { id: "code.read", label: "Code lesen", level: "read" },
    { id: "issues.read", label: "Issues/PRs lesen", level: "read" },
  ],
  tools,
  healthCheck,

  async listObjects(ctx) {
    const api = new GitHubApi(ctx);
    const objects = [];
    for (const installation of await api.installations()) {
      if (installation.suspended_at) continue;
      const repos = await api.paginate<GhRepo>("/installation/repositories", { installationId: installation.id }, {
        pick: (data) => (data as { repositories: GhRepo[] }).repositories,
        maxPages: 50,
      });
      for (const repo of repos) {
        const metadata: RepoMetadata = {
          installationId: installation.id,
          private: repo.private,
          defaultBranch: repo.default_branch,
          description: repo.description,
          archived: repo.archived,
          htmlUrl: repo.html_url,
        };
        objects.push({ externalId: String(repo.id), kind: "repo", name: repo.full_name, metadata });
      }
    }
    return objects;
  },

  /** Issues und Pull Requests, die sich seit dem Zeitpunkt geändert haben. Commits folgen mit dem Index (M9). */
  async changesSince(ctx, object, since) {
    const { fullName } = repoOf(object);
    const issues = await new GitHubApi(ctx).paginate<GhIssue>(`/repos/${fullName}/issues`, auth(object), {
      query: { state: "all", since: since.toISOString(), sort: "updated", direction: "asc" },
    });
    return issues.map(
      (issue): Change => ({
        id: `${issue.pull_request ? "pr" : "issue"}#${issue.number}`,
        kind: new Date(issue.created_at) >= since ? "created" : "updated",
        at: issue.updated_at,
      }),
    );
  },
};
