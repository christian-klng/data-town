import { createVerify, generateKeyPairSync } from "node:crypto";
import Fastify from "fastify";

/**
 * Nachgebaute GitHub-API für Tests: eine Organisation "acme" mit drei Repos, eine Installation der App.
 * Prüft das JWT der App mit dem öffentlichen Schlüssel und das Installations-Token.
 */

export const TEST_APP_ID = "4242";
export const INSTALLATION_TOKEN = "ghs_test_installation_token";

export const { privateKey: TEST_PRIVATE_KEY, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function repo(id: number, name: string, description: string) {
  return {
    id,
    full_name: `acme/${name}`,
    private: true,
    default_branch: "main",
    description,
    archived: false,
    html_url: `https://github.com/acme/${name}`,
  };
}

const user = (login: string) => ({ login });

/** Ein Schreib-Token: nur für bestimmte Repos und mit genau diesen Rechten. */
export interface IssuedToken {
  repositoryIds: number[];
  permissions: Record<string, string>;
}

/** Eine schreibende Anfrage, wie sie bei GitHub angekommen ist. */
export interface FakeWrite {
  method: string;
  path: string;
  body: Record<string, unknown>;
  token: IssuedToken;
}

export interface FakeGitHub {
  url: string;
  /** Pfade aller Anfragen, um zu prüfen, was data-town abgefragt hat. */
  requests: string[];
  /** Alle schreibenden Anfragen mit dem Token, mit dem sie kamen. */
  writes: FakeWrite[];
  state: {
    repos: ReturnType<typeof repo>[];
    permissions: Record<string, string>;
    selection: "all" | "selected";
    /** Ist der Standard-Branch geschützt (Branch-Schutz)? Pro Repo-Name. */
    protectedBranches: Set<string>;
    /** Antwortet der Merge-Endpunkt mit 405 (z.B. weil der Branch-Schutz es verbietet)? */
    mergeBlocked: boolean;
  };
  close(): Promise<void>;
}

export async function startFakeGitHub(): Promise<FakeGitHub> {
  const state: FakeGitHub["state"] = {
    repos: [
      repo(11, "website", "Unsere Website"),
      repo(12, "gehaelter", "Gehaltsdaten"),
      repo(13, "neu", "Gerade angelegt"),
    ],
    permissions: { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
    selection: "selected",
    protectedBranches: new Set(["website"]),
    mergeBlocked: false,
  };
  const requests: string[] = [];
  const writes: FakeWrite[] = [];
  const writeTokens = new Map<string, IssuedToken>();
  const tokenOf = new Map<string, IssuedToken>();
  const rank = (level: string | undefined) => (level === "write" ? 2 : level === "read" ? 1 : 0);
  const app = Fastify();

  const verifyJwt = (authorization: string | undefined): boolean => {
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    const [header, payload, signature] = token.split(".");
    if (!header || !payload || !signature) return false;
    const valid = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string; exp: number };
    return valid && claims.iss === TEST_APP_ID && claims.exp > Date.now() / 1000;
  };

  app.addHook("onRequest", async (request, reply) => {
    requests.push(`${request.method} ${request.url.split("?")[0]}`);
    const path = request.url.split("?")[0]!;
    if (path.startsWith("/app-manifests/")) return;
    if (path.startsWith("/app")) {
      if (!verifyJwt(request.headers.authorization)) await reply.code(401).send({ message: "Bad credentials" });
      return;
    }
    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const issued = writeTokens.get(token);
    if (token !== INSTALLATION_TOKEN && !issued) {
      await reply.code(401).send({ message: "Bad credentials" });
      return;
    }
    if (request.method === "GET") return;
    // Schreiben nur mit einem Schreib-Token für genau dieses Repo und mit dem passenden Recht.
    const repoName = /^\/repos\/acme\/([^/]+)\//.exec(path)?.[1];
    const repoId = state.repos.find((entry) => entry.full_name === `acme/${repoName}`)?.id;
    const needed = path.includes("/git/") || path.endsWith("/merge") ? "contents" : path.includes("/pulls") ? "pull_requests" : "issues";
    if (!issued || repoId === undefined || !issued.repositoryIds.includes(repoId) || issued.permissions[needed] !== "write") {
      await reply.code(403).send({ message: "Resource not accessible by integration" });
      return;
    }
    tokenOf.set(request.id, issued);
  });
  // Der Inhalt ist erst nach onRequest gelesen.
  app.addHook("preHandler", async (request) => {
    const token = tokenOf.get(request.id);
    if (!token) return;
    tokenOf.delete(request.id);
    writes.push({ method: request.method, path: request.url.split("?")[0]!, body: (request.body ?? {}) as Record<string, unknown>, token });
  });

  const app_ = { id: Number(TEST_APP_ID), slug: "data-town-test", name: "data-town test", html_url: "https://github.com/apps/data-town-test", owner: user("acme") };
  app.get("/app", async () => app_);
  app.post<{ Params: { code: string } }>("/app-manifests/:code/conversions", async (request, reply) => {
    if (request.params.code !== "manifest-code") return reply.code(404).send({ message: "Not Found" });
    return { ...app_, pem: TEST_PRIVATE_KEY, client_id: "Iv1.x", client_secret: "geheim", webhook_secret: null };
  });
  app.get("/app/installations", async () => [
    {
      id: 1,
      account: { login: "acme", type: "Organization" },
      repository_selection: state.selection,
      permissions: state.permissions,
      suspended_at: null,
    },
  ]);
  app.post<{ Body: { permissions?: Record<string, string>; repository_ids?: number[] } | undefined }>(
    "/app/installations/1/access_tokens",
    async (request, reply) => {
      const expires_at = new Date(Date.now() + 3600_000).toISOString();
      const permissions = request.body?.permissions ?? state.permissions;
      // Wie GitHub: Mehr Rechte als installiert gibt es nicht.
      if (Object.entries(permissions).some(([key, level]) => rank(level) > rank(state.permissions[key]))) {
        return reply.code(422).send({ message: "The permissions requested are not granted to this application." });
      }
      if (!request.body?.repository_ids) return { token: INSTALLATION_TOKEN, expires_at };
      const token = `ghs_write_${writeTokens.size + 1}`;
      writeTokens.set(token, { repositoryIds: request.body.repository_ids, permissions });
      return { token, expires_at, permissions };
    },
  );
  app.get("/installation/repositories", async () => ({ total_count: state.repos.length, repositories: state.repos }));

  const issue = {
    number: 1,
    title: "Impressum aktualisieren",
    state: "open",
    body: "Die Adresse im Impressum ist veraltet.",
    user: user("anna"),
    labels: [{ name: "inhalt" }],
    comments: 1,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-10T10:00:00Z",
    closed_at: null,
    html_url: "https://github.com/acme/website/issues/1",
  };
  const pull = {
    ...issue,
    number: 2,
    title: "Neues Logo",
    body: "Tauscht das Logo aus.",
    html_url: "https://github.com/acme/website/pull/2",
    pull_request: {},
    merged_at: null,
    head: { ref: "logo" },
    base: { ref: "main" },
  };
  app.get("/repos/acme/website/issues", async () => [issue, pull]);
  app.get("/repos/acme/website/issues/1", async () => issue);
  app.get("/repos/acme/website/issues/1/comments", async () => [
    { id: 77, user: user("ben"), body: "Erledige ich morgen.", created_at: "2026-12-02T09:00:00Z" },
  ]);
  app.get("/repos/acme/website/pulls", async () => [pull]);
  app.get("/repos/acme/website/contents/", async () => [
    { type: "file", name: "README.md", path: "README.md", sha: "f".repeat(40), size: 20, html_url: null },
    { type: "dir", name: "src", path: "src", sha: "9".repeat(40), size: 0, html_url: null },
  ]);
  app.get("/repos/acme/website/contents/README.md", async () => ({
    type: "file",
    name: "README.md",
    path: "README.md",
    sha: "f".repeat(40),
    size: 20,
    encoding: "base64",
    content: Buffer.from("# Website\nHallo Welt\n").toString("base64"),
    html_url: "https://github.com/acme/website/blob/main/README.md",
  }));
  // Schreiben (✏️ und ⚡). Antworten nur so weit, wie data-town sie auswertet.
  let nextNumber = 10;
  let nextComment = 500;
  app.post<{ Body: { title: string } }>("/repos/acme/:repo/issues", async (request, reply) =>
    reply.code(201).send({
      ...issue,
      number: nextNumber,
      title: request.body.title,
      html_url: `https://github.com/acme/${(request.params as { repo: string }).repo}/issues/${nextNumber++}`,
    }),
  );
  app.post("/repos/acme/:repo/issues/:number/comments", async (_request, reply) => {
    const id = nextComment++;
    return reply.code(201).send({ id, html_url: `https://github.com/acme/website/issues/1#issuecomment-${id}` });
  });
  app.patch<{ Body: Record<string, string> }>("/repos/acme/:repo/issues/:number", async (request) => ({
    ...issue,
    ...request.body,
    number: Number((request.params as { number: string }).number),
  }));
  app.delete("/repos/acme/:repo/issues/comments/:id", async (_request, reply) => reply.code(204).send());
  app.get<{ Params: { repo: string; branch: string } }>("/repos/acme/:repo/branches/:branch", async (request) => ({
    name: request.params.branch,
    protected: state.protectedBranches.has(request.params.repo),
  }));
  app.get("/repos/acme/:repo/rules/branches/:branch", async () => []);
  app.get("/repos/acme/:repo/git/ref/heads/*", async () => ({ object: { sha: "a".repeat(40) } }));
  app.get("/repos/acme/:repo/git/commits/:sha", async () => ({ tree: { sha: "b".repeat(40) } }));
  app.post("/repos/acme/:repo/git/trees", async (_request, reply) => reply.code(201).send({ sha: "c".repeat(40) }));
  app.post("/repos/acme/:repo/git/commits", async (_request, reply) => reply.code(201).send({ sha: "d".repeat(40) }));
  app.post("/repos/acme/:repo/git/refs", async (_request, reply) => reply.code(201).send({ ref: "x" }));
  app.patch("/repos/acme/:repo/git/refs/heads/*", async () => ({ ref: "x" }));
  app.delete("/repos/acme/:repo/git/refs/heads/*", async (_request, reply) => reply.code(204).send());
  app.post<{ Body: { title: string; draft?: boolean } }>("/repos/acme/:repo/pulls", async (request, reply) =>
    reply.code(201).send({ ...pull, number: nextNumber++, title: request.body.title, draft: request.body.draft ?? false }),
  );
  app.put("/repos/acme/:repo/pulls/:number/merge", async (_request, reply) => {
    if (state.mergeBlocked) return reply.code(405).send({ message: "Base branch was modified. Review and try the merge again." });
    return { sha: "e".repeat(40), merged: true, message: "Pull Request successfully merged" };
  });

  // Darf nie abgefragt werden, solange das Repo gesperrt ist.
  app.get("/repos/acme/gehaelter/*", async () => [{ number: 99, title: "GEHEIM" }]);

  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { url, requests, writes, state, close: () => app.close() };
}

/** fetch, das Anfragen an api.github.com auf die nachgebaute API umlenkt. */
export function fetchVia(fake: FakeGitHub): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return fetch(url.replace("https://api.github.com", fake.url), init);
  };
}
