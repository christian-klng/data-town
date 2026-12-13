import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

/** OAuth-Client wie in einem KI-Werkzeug, nur im Speicher. */
export class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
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
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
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

/**
 * Verbindet einen MCP-Client über den ganzen OAuth-Ablauf. `approve` stimmt als die Person zu und liefert die
 * Weiterleitungs-Adresse mit dem Code.
 */
export async function connectMcp(
  url: URL,
  approve: (requestId: string) => Promise<string>,
  provider = new MemoryProvider(),
): Promise<{ client: Client; provider: MemoryProvider }> {
  try {
    await new Client({ name: "test-ki", version: "1.0.0" }).connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  const authorize = await fetch(provider.authorizationUrl!, { redirect: "manual" });
  const consent = new URL(authorize.headers.get("location")!);
  const redirectTo = new URL(await approve(consent.searchParams.get("anfrage")!));
  await new StreamableHTTPClientTransport(url, { authProvider: provider }).finishAuth(redirectTo.searchParams.get("code")!);
  const client = new Client({ name: "test-ki", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  return { client, provider };
}
