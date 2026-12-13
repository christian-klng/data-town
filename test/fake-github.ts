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

export interface FakeGitHub {
  url: string;
  /** Pfade aller Anfragen, um zu prüfen, was data-town abgefragt hat. */
  requests: string[];
  state: {
    repos: ReturnType<typeof repo>[];
    permissions: Record<string, string>;
    selection: "all" | "selected";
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
  };
  const requests: string[] = [];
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
    if (request.headers.authorization !== `Bearer ${INSTALLATION_TOKEN}`) {
      await reply.code(401).send({ message: "Bad credentials" });
    }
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
  app.post("/app/installations/1/access_tokens", async () => ({
    token: INSTALLATION_TOKEN,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  }));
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
    { user: user("ben"), body: "Erledige ich morgen.", created_at: "2026-12-02T09:00:00Z" },
  ]);
  app.get("/repos/acme/website/pulls", async () => [pull]);
  app.get("/repos/acme/website/contents/", async () => [
    { type: "file", name: "README.md", path: "README.md", size: 20, html_url: null },
    { type: "dir", name: "src", path: "src", size: 0, html_url: null },
  ]);
  app.get("/repos/acme/website/contents/README.md", async () => ({
    type: "file",
    name: "README.md",
    path: "README.md",
    size: 20,
    encoding: "base64",
    content: Buffer.from("# Website\nHallo Welt\n").toString("base64"),
    html_url: "https://github.com/acme/website/blob/main/README.md",
  }));
  // Darf nie abgefragt werden, solange das Repo gesperrt ist.
  app.get("/repos/acme/gehaelter/*", async () => [{ number: 99, title: "GEHEIM" }]);

  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { url, requests, state, close: () => app.close() };
}

/** fetch, das Anfragen an api.github.com auf die nachgebaute API umlenkt. */
export function fetchVia(fake: FakeGitHub): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return fetch(url.replace("https://api.github.com", fake.url), init);
  };
}
