import { z } from "zod";
import {
  AccessError,
  attributionFooter,
  UserFacingError,
  type Change,
  type Connector,
  type ConnectorContext,
  type ConnectorDocument,
  type HealthCheck,
  type SourceObject,
  type ToolDefinition,
  type ToolTarget,
} from "../types.js";
import { GitHubApi, permissionsFor, type Permissions } from "./api.js";

/**
 * GitHub-Connector: Objekte sind Repos. Zugang: GitHub App, in einer Organisation oder einem persönlichen
 * Konto installiert, Repos einzeln ausgewählt.
 *
 * Stufen (KONZEPT.md, Abschnitt 8, „✏️ und ⚡ bei GitHub“):
 * - 👁 Repos auflisten, Code lesen, Issues/PRs lesen,
 * - ✏️ Issue anlegen, kommentieren, Branch + Entwurfs-PR, auf Branches außer dem Standard-Branch pushen,
 *   Issues/PRs bearbeiten, schließen und wieder öffnen,
 * - ⚡ PR mergen, auf den Standard-Branch pushen, Branch löschen, Kommentar löschen.
 * Jeder schreibende Aufruf holt ein Token mit genau den nötigen Rechten, nur für das eine Repo. Was die KI schreibt,
 * trägt eine Fußzeile mit der Person und dem MCP.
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
  id: number;
  html_url?: string;
  user: GhUser | null;
  body: string | null;
  created_at: string;
}

interface GhContent {
  type: "file" | "dir" | "symlink" | "submodule";
  name: string;
  path: string;
  /** SHA des Inhalts (Git-Blob). */
  sha: string;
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
  const parts = comments.map(
    (comment) => `[${comment.user?.login ?? "–"}, ${date(comment.created_at)} · Kommentar ${comment.id}]\n${comment.body ?? ""}`,
  );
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
      // Sperrregel „höchstens X Datensätze“: Die Pipeline meldet das Kürzen, der Connector schneidet ab.
      const max = ctx.maxRecords ?? Infinity;
      const shown = lines.slice(0, max);
      return [
        {
          id: `dir:${path || "/"}`,
          title: `${fullName}/${path}`,
          text: shown.join("\n") || "(leer)",
          ...(lines.length > shown.length ? { extra: { truncatedFrom: lines.length } } : {}),
        },
      ];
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
      return [{ id: `file:${path}@${ref}`, logRef: `blob:${data.sha}`, title: path, url: data.html_url ?? undefined, text }];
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
          logRef: `issue#${issue.number}`,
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
          logRef: `pr#${pull.number}`,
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

// ---- ✏️ Entwurf und ⚡ Ausführen ----------------------------------------------------------------------------------

/** Token nur für dieses Repo und mit genau diesen Rechten. */
function writeAuth(object: SourceObject, permissions: Permissions) {
  return { installationId: repoOf(object).meta.installationId, write: { repositoryId: Number(object.externalId), permissions } };
}

const ISSUE_WRITE: Permissions = { metadata: "read", issues: "write", pull_requests: "write" };
const CONTENT_WRITE: Permissions = { metadata: "read", contents: "write" };
const PULL_WRITE: Permissions = { metadata: "read", contents: "write", pull_requests: "write" };

/** Regeln eines Rulesets, die Pushes direkt auf den Branch verhindern. */
const PROTECTING_RULES = new Set(["pull_request", "update", "non_fast_forward", "required_status_checks"]);

const titleParam = z.string().trim().min(1).max(256).describe("Titel");
const bodyParam = z.string().max(60_000).describe("Text in Markdown");
const branchParam = z.string().trim().min(1).max(250).describe("Name des Branches");
const filesParam = z
  .array(
    z.object({
      path: z.string().trim().min(1).max(1000).describe("Pfad der Datei im Repo, z.B. docs/anleitung.md"),
      content: z.string().max(1_000_000).describe("Vollständiger neuer Inhalt der Datei (Text)"),
    }),
  )
  .min(1)
  .max(50)
  .describe("Dateien, die angelegt oder ersetzt werden");
const messageParam = z.string().trim().min(1).max(500).describe("Commit-Nachricht");

function withFooter(ctx: ConnectorContext, text: string): string {
  return `${text.trimEnd()}\n\n---\n_${attributionFooter(ctx)}_`;
}

function commitMessage(ctx: ConnectorContext, message: string): string {
  return `${message.trim()}\n\n${attributionFooter(ctx)}`;
}

function checkPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  if (clean.split("/").some((part) => part === ".." || part === "." || part === "")) {
    throw new UserFacingError(`Ungültiger Pfad: ${path}`);
  }
  return clean;
}

/** Ist der Standard-Branch geschützt (Branch-Schutz oder Ruleset)? Ohne Schutz gibt es keine Pull Requests. */
async function defaultBranchProtected(api: GitHubApi, object: SourceObject): Promise<boolean> {
  const { fullName, meta } = repoOf(object);
  const branch = encodeURIComponent(meta.defaultBranch);
  const { data } = await api.request<{ protected?: boolean }>(`/repos/${fullName}/branches/${branch}`, { auth: auth(object) });
  if (data.protected) return true;
  const { data: rules } = await api.request<{ type: string }[]>(`/repos/${fullName}/rules/branches/${branch}`, { auth: auth(object) });
  return Array.isArray(rules) && rules.some((rule) => PROTECTING_RULES.has(rule.type));
}

/** Legt die Dateien als einen Commit auf `parent` an (Git-Daten-API) und liefert die SHA des Commits. */
async function commitFiles(
  api: GitHubApi,
  object: SourceObject,
  input: { parentRef: string; files: { path: string; content: string }[]; message: string },
  permissions: Permissions,
): Promise<{ parent: string; commit: string }> {
  const { fullName } = repoOf(object);
  const authWrite = writeAuth(object, permissions);
  const ref = await api.request<{ object: { sha: string } }>(`/repos/${fullName}/git/ref/heads/${encodePath(input.parentRef)}`, {
    auth: authWrite,
  });
  const parent = ref.data.object.sha;
  const parentCommit = await api.request<{ tree: { sha: string } }>(`/repos/${fullName}/git/commits/${parent}`, { auth: authWrite });
  const tree = await api.request<{ sha: string }>(`/repos/${fullName}/git/trees`, {
    auth: authWrite,
    method: "POST",
    body: {
      base_tree: parentCommit.data.tree.sha,
      tree: input.files.map((file) => ({ path: checkPath(file.path), mode: "100644", type: "blob", content: file.content })),
    },
  });
  const commit = await api.request<{ sha: string }>(`/repos/${fullName}/git/commits`, {
    auth: authWrite,
    method: "POST",
    body: { message: input.message, tree: tree.data.sha, parents: [parent] },
  });
  return { parent, commit: commit.data.sha };
}

/** Kurzer Branch-Name aus einem Titel: klein, nur a–z, 0–9 und Bindestriche. */
export function branchSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "aenderung";
}

async function pushFiles(
  ctx: ConnectorContext,
  object: SourceObject,
  input: Record<string, unknown>,
  branch: string,
): Promise<ConnectorDocument[]> {
  const { fullName } = repoOf(object);
  const api = new GitHubApi(ctx);
  const { commit } = await commitFiles(
    api,
    object,
    {
      parentRef: branch,
      files: input.files as { path: string; content: string }[],
      message: commitMessage(ctx, String(input.message)),
    },
    CONTENT_WRITE,
  );
  await api.request(`/repos/${fullName}/git/refs/heads/${encodePath(branch)}`, {
    auth: writeAuth(object, CONTENT_WRITE),
    method: "PATCH",
    body: { sha: commit, force: false },
  });
  const files = (input.files as { path: string }[]).map((file) => file.path);
  return [
    {
      id: `commit:${commit.slice(0, 12)}@${branch}`,
      logRef: `commit:${commit.slice(0, 12)}`,
      title: `Commit auf ${branch}`,
      url: `https://github.com/${fullName}/commit/${commit}`,
      text: `Commit ${commit.slice(0, 12)} auf ${branch} gepusht.\nDateien: ${files.join(", ")}`,
    },
  ];
}

const writeTools: ToolDefinition[] = [
  {
    name: "github_create_issue",
    actionId: "issues.create",
    title: "GitHub: Issue anlegen",
    description: "Legt ein Issue in einem freigegebenen Repo an (Titel und Text). Wird mit der Person gekennzeichnet.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, title: titleParam, body: bodyParam.default("") },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const { data } = await new GitHubApi(ctx).request<GhIssue>(`/repos/${fullName}/issues`, {
        auth: writeAuth(object, ISSUE_WRITE),
        method: "POST",
        body: { title: String(input.title), body: withFooter(ctx, String(input.body ?? "")) },
      });
      return [{ id: `issue#${data.number}`, logRef: `issue#${data.number}`, title: data.title, url: data.html_url, text: `Issue #${data.number} angelegt: ${data.title}` }];
    },
  },
  {
    name: "github_comment",
    actionId: "comments.create",
    title: "GitHub: Kommentieren",
    description: "Schreibt einen Kommentar an ein Issue oder einen Pull Request.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, number: numberParam.describe("Nummer des Issues oder Pull Requests"), body: bodyParam.min(1) },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const number = Number(input.number);
      const { data } = await new GitHubApi(ctx).request<GhComment>(`/repos/${fullName}/issues/${number}/comments`, {
        auth: writeAuth(object, ISSUE_WRITE),
        method: "POST",
        body: { body: withFooter(ctx, String(input.body)) },
      });
      return [
        { id: `comment:${data.id}`, logRef: `comment:${data.id}`, title: `Kommentar an #${number}`, url: data.html_url, text: `Kommentar ${data.id} an #${number} geschrieben.` },
      ];
    },
  },
  {
    name: "github_create_pull_request",
    actionId: "pulls.create",
    title: "GitHub: Branch und Entwurfs-PR anlegen",
    description:
      "Legt einen neuen Branch data-town/<name> vom Standard-Branch an, speichert die Dateien als einen Commit und öffnet einen " +
      "Entwurfs-Pull-Request. Geht nur, wenn der Standard-Branch geschützt ist. Mergen kann die KI damit nicht.",
    objectParam: "repo",
    inputSchema: {
      repo: repoParam,
      title: titleParam,
      body: bodyParam.default(""),
      branch: z.string().trim().max(60).optional().describe("Kurzname für den Branch; ohne Angabe aus dem Titel"),
      files: filesParam,
    },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName, meta } = repoOf(object);
      const api = new GitHubApi(ctx);
      if (!(await defaultBranchProtected(api, object))) {
        throw new UserFacingError(
          `Standard-Branch nicht geschützt: In ${fullName} hat ${meta.defaultBranch} weder Branch-Schutz noch Ruleset. ` +
            "Pull Requests legt Data Town nur in Repos mit geschütztem Standard-Branch an. Issues und Kommentare gehen trotzdem.",
        );
      }
      const branch = `data-town/${branchSlug(String(input.branch || input.title))}`;
      const { commit } = await commitFiles(
        api,
        object,
        { parentRef: meta.defaultBranch, files: input.files as { path: string; content: string }[], message: commitMessage(ctx, String(input.title)) },
        PULL_WRITE,
      );
      try {
        await api.request(`/repos/${fullName}/git/refs`, {
          auth: writeAuth(object, PULL_WRITE),
          method: "POST",
          body: { ref: `refs/heads/${branch}`, sha: commit },
        });
      } catch (error) {
        if (error instanceof UserFacingError && /exist/i.test(error.message)) {
          throw new UserFacingError(`Den Branch ${branch} gibt es schon. Bitte einen anderen Kurznamen wählen.`);
        }
        throw error;
      }
      const body = { title: String(input.title), body: withFooter(ctx, String(input.body ?? "")), head: branch, base: meta.defaultBranch };
      let pull: GhPull;
      let draft = true;
      try {
        ({ data: pull } = await api.request<GhPull>(`/repos/${fullName}/pulls`, {
          auth: writeAuth(object, PULL_WRITE),
          method: "POST",
          body: { ...body, draft: true },
        }));
      } catch (error) {
        // Manche Repos (privat im kostenlosen Tarif) kennen keine Entwürfe: dann als normaler PR, der Mensch merged.
        if (!(error instanceof UserFacingError && /draft/i.test(error.message))) throw error;
        draft = false;
        ({ data: pull } = await api.request<GhPull>(`/repos/${fullName}/pulls`, {
          auth: writeAuth(object, PULL_WRITE),
          method: "POST",
          body,
        }));
      }
      return [
        {
          id: `pr#${pull.number}`,
          logRef: `pr#${pull.number}`,
          title: pull.title,
          url: pull.html_url,
          text: `${draft ? "Entwurfs-PR" : "Pull Request (Entwürfe gibt es in diesem Repo nicht)"} #${pull.number} angelegt: ${branch} → ${meta.defaultBranch}.`,
          extra: { branch },
        },
      ];
    },
  },
  {
    name: "github_push_files",
    actionId: "branches.push",
    title: "GitHub: Auf einen Branch pushen",
    description: "Speichert Dateien als Commit auf einem bestehenden Branch. Nicht auf den Standard-Branch.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, branch: branchParam, message: messageParam, files: filesParam },
    async run(ctx, input, target) {
      const object = single(target);
      const branch = String(input.branch);
      if (branch === repoOf(object).meta.defaultBranch) {
        throw new UserFacingError(`${branch} ist der Standard-Branch. Darauf zu pushen ist ⚡ Ausführen (github_push_default_branch).`);
      }
      return pushFiles(ctx, object, input, branch);
    },
  },
  {
    name: "github_update_issue",
    actionId: "issues.update",
    title: "GitHub: Issue oder PR bearbeiten",
    description: "Ändert Titel oder Text eines Issues oder Pull Requests, schließt ihn oder öffnet ihn wieder.",
    objectParam: "repo",
    inputSchema: {
      repo: repoParam,
      number: numberParam.describe("Nummer des Issues oder Pull Requests"),
      title: titleParam.optional(),
      body: bodyParam.optional(),
      state: z.enum(["open", "closed"]).optional().describe("open zum Öffnen, closed zum Schließen"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const number = Number(input.number);
      const change: Record<string, string> = {};
      if (input.title !== undefined) change.title = String(input.title);
      if (input.body !== undefined) change.body = withFooter(ctx, String(input.body));
      if (input.state !== undefined) change.state = String(input.state);
      if (Object.keys(change).length === 0) throw new UserFacingError("Keine Änderung angegeben (title, body oder state).");
      const { data } = await new GitHubApi(ctx).request<GhIssue>(`/repos/${fullName}/issues/${number}`, {
        auth: writeAuth(object, ISSUE_WRITE),
        method: "PATCH",
        body: change,
      });
      const kind = data.pull_request ? "pr" : "issue";
      return [
        {
          id: `${kind}#${data.number}`,
          logRef: `${kind}#${data.number}`,
          title: data.title,
          url: data.html_url,
          text: `#${data.number} geändert (${Object.keys(change).join(", ")}). Status: ${data.state === "open" ? "offen" : "geschlossen"}.`,
        },
      ];
    },
  },
  {
    name: "github_merge_pull_request",
    actionId: "pulls.merge",
    title: "GitHub: Pull Request mergen",
    description: "Merged einen Pull Request in seinen Ziel-Branch. Endgültig. GitHub lehnt ab, wenn der Branch-Schutz es verbietet.",
    objectParam: "repo",
    inputSchema: {
      repo: repoParam,
      number: numberParam.describe("Nummer des Pull Requests"),
      method: z.enum(["merge", "squash", "rebase"]).default("merge").describe("merge, squash oder rebase"),
    },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const number = Number(input.number);
      const { data } = await new GitHubApi(ctx).request<{ sha: string; merged: boolean; message: string }>(
        `/repos/${fullName}/pulls/${number}/merge`,
        {
          auth: writeAuth(object, PULL_WRITE),
          method: "PUT",
          body: { merge_method: String(input.method ?? "merge"), commit_message: attributionFooter(ctx) },
        },
      );
      if (!data.merged) throw new UserFacingError(`Nicht gemergt: ${data.message}`);
      return [{ id: `pr#${number}`, logRef: `pr#${number}`, title: `Pull Request #${number}`, text: `Pull Request #${number} gemergt (${data.sha.slice(0, 12)}).` }];
    },
  },
  {
    name: "github_push_default_branch",
    actionId: "default_branch.push",
    title: "GitHub: Auf den Standard-Branch pushen",
    description: "Speichert Dateien als Commit direkt auf dem Standard-Branch. Ist er geschützt, lehnt GitHub ab.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, message: messageParam, files: filesParam },
    async run(ctx, input, target) {
      const object = single(target);
      return pushFiles(ctx, object, input, repoOf(object).meta.defaultBranch);
    },
  },
  {
    name: "github_delete_branch",
    actionId: "branches.delete",
    title: "GitHub: Branch löschen",
    description: "Löscht einen Branch. Der Standard-Branch lässt sich nicht löschen.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, branch: branchParam },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName, meta } = repoOf(object);
      const branch = String(input.branch);
      if (branch === meta.defaultBranch) throw new UserFacingError("Der Standard-Branch lässt sich nicht löschen.");
      await new GitHubApi(ctx).request(`/repos/${fullName}/git/refs/heads/${encodePath(branch)}`, {
        auth: writeAuth(object, CONTENT_WRITE),
        method: "DELETE",
      });
      return [{ id: `branch:${branch}`, logRef: `branch:${branch}`, title: branch, text: `Branch ${branch} gelöscht.` }];
    },
  },
  {
    name: "github_delete_comment",
    actionId: "comments.delete",
    title: "GitHub: Kommentar löschen",
    description: "Löscht einen Kommentar an einem Issue oder Pull Request. Die Nummer steht beim Lesen als „Kommentar <Nummer>“.",
    objectParam: "repo",
    inputSchema: { repo: repoParam, comment_id: z.number().int().min(1).describe("Nummer des Kommentars") },
    async run(ctx, input, target) {
      const object = single(target);
      const { fullName } = repoOf(object);
      const id = Number(input.comment_id);
      await new GitHubApi(ctx).request(`/repos/${fullName}/issues/comments/${id}`, {
        auth: writeAuth(object, ISSUE_WRITE),
        method: "DELETE",
      });
      return [{ id: `comment:${id}`, logRef: `comment:${id}`, title: `Kommentar ${id}`, text: `Kommentar ${id} gelöscht.` }];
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

  // Vorgesehen ist, was die Einstellung der Quelle verlangt: „Nur lesen“ oder Lese- und Schreibrechte.
  const expected = permissionsFor(ctx.source.accessLevel ?? "read");
  const extra: string[] = [];
  const missing: string[] = [];
  for (const installation of active) {
    const owner = installation.account?.login ?? String(installation.id);
    for (const [permission, level] of Object.entries(installation.permissions)) {
      const allowed = expected[permission];
      if (!allowed || (allowed === "read" && level !== "read")) extra.push(`${owner}: ${permission} (${level})`);
    }
    for (const [permission, level] of Object.entries(expected)) {
      const actual = installation.permissions[permission];
      if (!actual || (level === "write" && actual !== "write")) missing.push(`${owner}: ${permission} (${level})`);
    }
  }
  const readOnly = (ctx.source.accessLevel ?? "read") === "read";
  if (extra.length) {
    checks.push({ id: "permissions", label: "Rechte", status: "red", message: `Mehr Rechte als vorgesehen: ${extra.join(", ")}.` });
  } else if (missing.length) {
    checks.push({
      id: "permissions",
      label: "Rechte",
      status: "yellow",
      message: readOnly
        ? `Es fehlen Rechte: ${missing.join(", ")}.`
        : `Für ✏️ fehlen Rechte bei GitHub: ${missing.join(", ")}. Bitte die Rechte der App bei GitHub erweitern und die Installation bestätigen.`,
    });
  } else {
    checks.push({
      id: "permissions",
      label: "Rechte",
      status: "green",
      message: readOnly ? "Nur Leserechte, wie vorgesehen." : "Lese- und Schreibrechte, wie vorgesehen.",
    });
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
  actions: [
    { id: "repos.list", label: "Repos auflisten", level: "read" },
    { id: "code.read", label: "Code lesen", level: "read" },
    { id: "issues.read", label: "Issues/PRs lesen", level: "read" },
    { id: "issues.create", label: "Issue anlegen", level: "draft" },
    { id: "comments.create", label: "Kommentieren", level: "draft" },
    { id: "pulls.create", label: "Branch + Entwurfs-PR anlegen", level: "draft" },
    { id: "branches.push", label: "Auf Branch pushen (nicht Standard-Branch)", level: "draft" },
    { id: "issues.update", label: "Issues/PRs bearbeiten, schließen, öffnen", level: "draft" },
    { id: "pulls.merge", label: "PR mergen", level: "execute" },
    { id: "default_branch.push", label: "Auf Standard-Branch pushen", level: "execute" },
    { id: "branches.delete", label: "Branch löschen", level: "execute" },
    { id: "comments.delete", label: "Kommentar löschen", level: "execute" },
  ],
  tools: [...tools, ...writeTools],
  healthCheck,

  writeTargetProblem(object) {
    return (object.metadata as Partial<RepoMetadata>).archived ? "archiviert" : null;
  },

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
