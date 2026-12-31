// Prüft die Vorlagen für Coolify und Docker Compose, damit sie nicht auseinanderlaufen. Aufruf: node deploy/check.mjs
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const file = (name) => new URL(name, import.meta.url).pathname;
const version = JSON.parse(readFileSync(file("../package.json"), "utf8")).version;
const values = {
  DATA_TOWN_DOMAIN: "data-town.example.org",
  DATA_TOWN_MASTER_KEY: "x".repeat(64),
  POSTGRES_PASSWORD: "x",
  DATA_TOWN_IMAGE: "ghcr.io/christian-klng/data-town",
  DATA_TOWN_VERSION: version,
  SERVICE_USER_POSTGRES: "x",
  SERVICE_PASSWORD_POSTGRES: "x",
  SERVICE_PASSWORD_64_MASTERKEY: "x".repeat(64),
};

/** Rechnet die Vorlage mit docker compose aus. Bricht ab, wenn sie ungültig ist. */
function services(template) {
  const args = ["compose", "--env-file", "/dev/null", "-f", file(template), "config", "--format", "json"];
  return JSON.parse(execFileSync("docker", args, { env: { ...process.env, COMPOSE_PROFILES: "caddy", ...values } })).services;
}

const errors = [];
const same = (what, a, b) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) errors.push(`${what}: Coolify ${JSON.stringify(a)}, Docker ${JSON.stringify(b)}`);
};

const coolify = services("docker-compose.yml");
const docker = services("docker/docker-compose.yml");
for (const name of ["web", "worker", "postgres"]) {
  same(`${name}: Image`, coolify[name].image, docker[name].image);
  same(`${name}: Befehl`, coolify[name].command, docker[name].command);
  // SERVICE_… erzeugt Coolify. DATA_TOWN_MANAGED gilt nur für betreute Instanzen, die laufen auf Coolify.
  const variables = (service) =>
    Object.keys(service.environment ?? {}).filter((key) => !key.startsWith("SERVICE_") && key !== "DATA_TOWN_MANAGED").sort();
  same(`${name}: Variablen`, variables(coolify[name]), variables(docker[name]));
}

const example = /^DATA_TOWN_VERSION=(.*)$/m.exec(readFileSync(file("docker/.env.example"), "utf8"))?.[1];
if (example !== version) errors.push(`deploy/docker/.env.example nennt Version ${example}, package.json ${version}`);

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("Beide Vorlagen sind gültig und passen zusammen.");
