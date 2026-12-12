// Richtet das lokale Test-Authentik (dev/docker-compose.yml, Profil "idp") für data-town ein:
// OIDC-Provider + Anwendung "data-town" und zwei Testnutzer.
//
//   node dev/authentik-setup.mjs [redirect-uri]
//
// Standard-Redirect-URI: http://localhost:3000/auth/callback. Das Skript kann mehrfach laufen.
// Alle Werte sind reine Testwerte für die lokale Umgebung.

import { execFileSync } from "node:child_process";

const BASE = "http://localhost:9000";
const API_TOKEN = "authentik-dev-api-token-0001";
const REDIRECT_URI = process.argv[2] ?? "http://localhost:3000/auth/callback";

const CLIENT_ID = "data-town-dev";
const CLIENT_SECRET = "data-town-dev-client-secret";
const USERS = [
  // Admin mit zweitem Faktor: statischer Code als Ersatz für eine Authenticator-App.
  { username: "anna", name: "Anna Admin", email: "anna@firma.test", password: "anna_dev_pw", staticToken: "11112222" },
  { username: "ben", name: "Ben Mitarbeiter", email: "ben@firma.test", password: "ben_dev_pw" },
];

async function api(method, path, body) {
  const response = await fetch(`${BASE}/api/v3${path}`, {
    method,
    headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function first(path) {
  const { results } = await api("GET", path);
  return results[0];
}

async function waitForAuthentik() {
  for (let i = 0; i < 150; i++) {
    try {
      // Erst bereit, wenn der Worker die Standard-Abläufe angelegt hat.
      const response = await fetch(`${BASE}/api/v3/flows/instances/?slug=default-provider-invalidation-flow`, {
        headers: { authorization: `Bearer ${API_TOKEN}` },
      });
      if (response.ok && (await response.json()).results.length > 0) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Authentik ist nach 5 Minuten nicht erreichbar.");
}

await waitForAuthentik();

const authorizationFlow = await first("/flows/instances/?slug=default-provider-authorization-implicit-consent");
const invalidationFlow = await first("/flows/instances/?slug=default-provider-invalidation-flow");
const signingKey = await first("/crypto/certificatekeypairs/?has_key=true&ordering=name");
const scopes = await api("GET", "/propertymappings/provider/scope/?page_size=100");
const mappings = scopes.results
  .filter((m) => ["openid", "email", "profile"].includes(m.scope_name) && m.managed?.startsWith("goauthentik.io/"))
  .map((m) => m.pk);

const providerBody = {
  name: "data-town",
  authorization_flow: authorizationFlow.pk,
  invalidation_flow: invalidationFlow.pk,
  client_type: "confidential",
  // Seit Authentik 2026.x muss jeder Grant-Typ ausdrücklich erlaubt sein.
  grant_types: ["authorization_code"],
  client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET,
  redirect_uris: [{ matching_mode: "strict", url: REDIRECT_URI }],
  property_mappings: mappings,
  signing_key: signingKey.pk,
  sub_mode: "hashed_user_id",
};
let provider = await first("/providers/oauth2/?name=data-town");
provider = provider
  ? await api("PUT", `/providers/oauth2/${provider.pk}/`, providerBody)
  : await api("POST", "/providers/oauth2/", providerBody);

const application = await first("/core/applications/?slug=data-town");
const applicationBody = { name: "data-town", slug: "data-town", provider: provider.pk };
if (application) await api("PUT", `/core/applications/${application.slug}/`, applicationBody);
else await api("POST", "/core/applications/", applicationBody);

for (const user of USERS) {
  let existing = await first(`/core/users/?username=${user.username}`);
  const body = { username: user.username, name: user.name, email: user.email, is_active: true, path: "users" };
  existing = existing
    ? await api("PUT", `/core/users/${existing.pk}/`, body)
    : await api("POST", "/core/users/", body);
  await api("POST", `/core/users/${existing.pk}/set_password/`, { password: user.password });

  if (user.staticToken) {
    // Statische Codes lassen sich über die API nicht mit festem Wert anlegen, daher über die Authentik-Shell.
    const code = [
      "from authentik.core.models import User",
      "from authentik.stages.authenticator_static.models import StaticDevice, StaticToken",
      `u = User.objects.get(username='${user.username}')`,
      "StaticDevice.objects.filter(user=u).delete()",
      "d = StaticDevice.objects.create(user=u, name='Testcodes', confirmed=True)",
      `[StaticToken.objects.create(device=d, token='${user.staticToken}') for _ in range(20)]`,
    ].join("; ");
    execFileSync(
      "docker",
      ["compose", "-f", new URL("docker-compose.yml", import.meta.url).pathname, "exec", "-T", "authentik-worker", "ak", "shell", "-c", code],
      { stdio: "inherit" },
    );
  }
}

console.log(`
Authentik ist eingerichtet.

In der data-town-Einrichtung eintragen:
  Issuer-Adresse:  ${BASE}/application/o/data-town/
  Client-ID:       ${CLIENT_ID}
  Client-Secret:   ${CLIENT_SECRET}
  Redirect-URI:    ${REDIRECT_URI}

Testnutzer:
  anna / anna_dev_pw   zweiter Faktor: statischer Code 11112222
  ben  / ben_dev_pw    ohne zweiten Faktor
`);
