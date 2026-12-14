import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/**
 * Protokoll der Test-Clients: Standard ist 2026-07-28 (fest, ohne Rückfall, damit ein Fehler nicht still auf 2025
 * ausweicht). Mit MCP_TEST_ERA=legacy sprechen alle Test-Clients 2025-11-25 über initialize, so wie ältere Clients
 * (`npm run test:legacy`).
 */
export const TEST_ERA: "modern" | "legacy" = process.env.MCP_TEST_ERA === "legacy" ? "legacy" : "modern";

export function testClient(name = "test-ki", era: "modern" | "legacy" = TEST_ERA): Client {
  return new Client(
    { name, version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
}

/** OAuth-Client wie in einem KI-Werkzeug, nur im Speicher. */
export class MemoryProvider implements OAuthClientProvider {
  info?: StoredOAuthClientInformation;
  saved?: StoredOAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  get redirectUrl() {
    return "http://localhost:7777/callback";
  }
  get clientMetadata() {
    return {
      client_name: "Test-KI",
      redirect_uris: ["http://localhost:7777/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: StoredOAuthClientInformation) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

export function transport(url: URL, provider: OAuthClientProvider) {
  return new StreamableHTTPClientTransport(url, { authProvider: provider });
}

/**
 * Verbindet einen MCP-Client über den ganzen OAuth-Ablauf. `approve` stimmt als die Person zu und liefert die
 * Weiterleitungs-Adresse mit dem Code. Der Client prüft dabei `iss` (RFC 9207).
 */
export async function connectMcp(
  url: URL,
  approve: (requestId: string) => Promise<string>,
  provider = new MemoryProvider(),
  era: "modern" | "legacy" = TEST_ERA,
): Promise<{ client: Client; provider: MemoryProvider }> {
  try {
    await testClient("test-ki", era).connect(transport(url, provider));
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  const authorize = await fetch(provider.authorizationUrl!, { redirect: "manual" });
  const consent = new URL(authorize.headers.get("location")!);
  const redirectTo = new URL(await approve(consent.searchParams.get("anfrage")!));
  await transport(url, provider).finishAuth(redirectTo.searchParams);
  const client = testClient("test-ki", era);
  await client.connect(transport(url, provider));
  return { client, provider };
}
