import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { z } from "zod";
import { createLogger, type Logger } from "../logger.js";
import { fetchLatestRelease, isNewer } from "../ops/updates.js";

/**
 * Betreiber-Sicht (KONZEPT.md, Abschnitt 12): ein Überblick über alle Instanzen, nur Gesundheit und Version.
 *
 * - Fragt jede Minute das öffentliche /health der Instanzen ab. An den Instanzen ändert sich nichts.
 * - Keine Datenbank: Die Liste kommt aus OPERATOR_INSTANCES, der letzte Zustand liegt im Speicher.
 * - Geschützt mit Passwort (HTTP Basic Auth), weil schon die Kundenliste vertraulich ist.
 */

const POLL_INTERVAL_MS = 60_000;
const RELEASE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 10_000;

export interface Instance {
  name: string;
  url: string;
}

export type InstanceState = "ok" | "degraded" | "down" | "unknown";

export interface InstanceStatus extends Instance {
  state: InstanceState;
  version: string | null;
  schemaVersion: number | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  lastReachableAt: string | null;
  error: string | null;
}

const configSchema = z.object({
  OPERATOR_INSTANCES: z.string({ error: "OPERATOR_INSTANCES fehlt" }).transform((value, ctx) => {
    try {
      return parseInstances(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  OPERATOR_PASSWORD: z
    .string({ error: "OPERATOR_PASSWORD fehlt" })
    .min(16, "OPERATOR_PASSWORD muss mindestens 16 Zeichen lang sein"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_VERSION: z.string().min(1).default("dev"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  UPDATE_CHECK: z.preprocess((value) => (value === "" ? undefined : value), z.stringbool().default(true)),
});

export type OperatorConfig = z.infer<typeof configSchema>;

export function loadOperatorConfig(env: NodeJS.ProcessEnv = process.env): OperatorConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`).join("\n");
    throw new Error(`Ungültige Konfiguration der Betreiber-Sicht:\n${details}`);
  }
  return result.data;
}

/** „Kunde A=https://a.example.de, Kunde B=https://b.example.de“, Kommas oder Zeilenumbrüche trennen. */
export function parseInstances(value: string): Instance[] {
  const instances: Instance[] = [];
  for (const part of value.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean)) {
    const separator = part.lastIndexOf("=");
    if (separator <= 0) throw new Error(`Eintrag "${part}" hat nicht die Form Name=Adresse`);
    const name = part.slice(0, separator).trim();
    const raw = part.slice(separator + 1).trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`Adresse "${raw}" bei "${name}" ist ungültig`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Adresse "${raw}" bei "${name}" ist ungültig`);
    instances.push({ name, url: url.origin });
  }
  if (instances.length === 0) throw new Error("Keine Instanz angegeben");
  return instances;
}

export interface Operator {
  app: FastifyInstance;
  /** Fragt alle Instanzen einmal ab (für Tests und den Takt). */
  poll(): Promise<void>;
  /** Fragt GitHub nach der neuesten Version. */
  refreshLatestRelease(): Promise<void>;
  statuses(): InstanceStatus[];
}

export function buildOperator(options: {
  instances: Instance[];
  password: string;
  version: string;
  logger: Logger;
  updateCheck?: boolean;
  fetch?: typeof fetch;
}): Operator {
  const fetchFn = options.fetch ?? fetch;
  let latestVersion: string | null = null;
  const state = new Map<string, InstanceStatus>(
    options.instances.map((instance) => [
      instance.url,
      {
        ...instance,
        state: "unknown",
        version: null,
        schemaVersion: null,
        updateAvailable: false,
        checkedAt: null,
        lastReachableAt: null,
        error: null,
      },
    ]),
  );

  const pollOne = async (instance: Instance): Promise<void> => {
    const previous = state.get(instance.url);
    const checkedAt = new Date().toISOString();
    try {
      const response = await fetchFn(`${instance.url}/health`, {
        headers: { accept: "application/json", "user-agent": "data-town-betreiber" },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => null)) as {
        status?: unknown;
        version?: unknown;
        database?: { schemaVersion?: unknown };
      } | null;
      const status = body?.status;
      if (!body || (status !== "ok" && status !== "degraded" && status !== "down")) {
        throw new Error(`Unerwartete Antwort (HTTP ${response.status})`);
      }
      const version = typeof body.version === "string" ? body.version.slice(0, 40) : null;
      const schemaVersion = typeof body.database?.schemaVersion === "number" ? body.database.schemaVersion : null;
      state.set(instance.url, {
        ...instance,
        state: status,
        version,
        schemaVersion,
        updateAvailable: version !== null && latestVersion !== null && isNewer(latestVersion, version),
        checkedAt,
        lastReachableAt: checkedAt,
        error: status === "down" ? "Datenbank nicht erreichbar" : null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.set(instance.url, {
        ...instance,
        state: "down",
        version: previous?.version ?? null,
        schemaVersion: previous?.schemaVersion ?? null,
        updateAvailable: previous?.updateAvailable ?? false,
        checkedAt,
        lastReachableAt: previous?.lastReachableAt ?? null,
        error: message.includes("timeout") || message.includes("aborted") ? "Zeitüberschreitung" : "nicht erreichbar",
      });
      options.logger.warn({ instance: instance.name, err: message }, "Instanz nicht erreichbar");
    }
  };

  const app = Fastify({ loggerInstance: options.logger as FastifyBaseLogger, trustProxy: true });
  const expected = createHash("sha256").update(options.password).digest();

  // Eigene Gesundheitsprüfung für Coolify, ohne Passwort und ohne Inhalt.
  app.get("/health", { logLevel: "warn" }, async () => ({ status: "ok", version: options.version }));

  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;
    const header = request.headers.authorization ?? "";
    const decoded = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8") : "";
    const password = decoded.slice(decoded.indexOf(":") + 1);
    const given = createHash("sha256").update(password).digest();
    if (!header.startsWith("Basic ") || !timingSafeEqual(given, expected)) {
      await reply
        .code(401)
        .header("www-authenticate", 'Basic realm="Data Town Betreiber", charset="UTF-8"')
        .send({ error: "not_authenticated" });
    }
  });

  app.get("/api/instances", async () => ({ latestVersion, instances: [...state.values()] }));

  app.get("/", async (_request, reply) => {
    return reply
      .type("text/html; charset=utf-8")
      .header("cache-control", "no-store")
      .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'")
      .send(renderPage([...state.values()], latestVersion, options.version));
  });

  return {
    app,
    async poll() {
      await Promise.all(options.instances.map(pollOne));
    },
    async refreshLatestRelease() {
      if (options.updateCheck === false) return;
      try {
        latestVersion = (await fetchLatestRelease(fetchFn)).version;
        for (const status of state.values()) {
          status.updateAvailable = status.version !== null && isNewer(latestVersion, status.version);
        }
      } catch (error) {
        options.logger.warn({ err: error instanceof Error ? error.message : error }, "Neueste Version nicht abrufbar");
      }
    },
    statuses: () => [...state.values()],
  };
}

/** Einstieg für die Rolle „operator“. */
export async function startOperator(): Promise<void> {
  let config: OperatorConfig;
  try {
    config = loadOperatorConfig();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  const logger = createLogger(config, "operator");
  const operator = buildOperator({
    instances: config.OPERATOR_INSTANCES,
    password: config.OPERATOR_PASSWORD,
    version: config.APP_VERSION,
    logger,
    updateCheck: config.UPDATE_CHECK,
  });
  await operator.refreshLatestRelease();
  void operator.poll();
  const pollTimer = setInterval(() => void operator.poll(), POLL_INTERVAL_MS);
  const releaseTimer = setInterval(() => void operator.refreshLatestRelease(), RELEASE_INTERVAL_MS);
  await operator.app.listen({ host: config.HOST, port: config.PORT });
  logger.info({ instances: config.OPERATOR_INSTANCES.length }, "Betreiber-Sicht gestartet");

  const shutdown = async () => {
    clearInterval(pollTimer);
    clearInterval(releaseTimer);
    await operator.app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

// ---- Seite -----------------------------------------------------------------------------------------------------

const STATE_LABELS: Record<InstanceState, string> = {
  ok: "ok",
  degraded: "eingeschränkt",
  down: "nicht erreichbar",
  unknown: "noch nicht abgefragt",
};

function renderPage(statuses: InstanceStatus[], latestVersion: string | null, ownVersion: string): string {
  const counts = { ok: 0, degraded: 0, down: 0, unknown: 0 };
  for (const status of statuses) counts[status.state]++;
  const rows = statuses
    .map(
      (status) => `
      <tr>
        <td><span class="dot ${status.state}" aria-hidden="true"></span>${esc(STATE_LABELS[status.state])}</td>
        <td><strong>${esc(status.name)}</strong><br><a href="${esc(status.url)}" rel="noreferrer">${esc(status.url.replace(/^https?:\/\//, ""))}</a></td>
        <td>${esc(status.version ?? "–")}${status.updateAvailable ? ` <span class="chip">Update verfügbar</span>` : ""}</td>
        <td>${status.schemaVersion ?? "–"}</td>
        <td>${esc(formatTime(status.lastReachableAt))}${status.error ? `<br><span class="muted">${esc(status.error)}</span>` : ""}</td>
      </tr>`,
    )
    .join("");
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Data Town – Betreiber</title>
<style>
  :root { --accent:#5e6ad2; --text:#1b1b1f; --muted:#6b6f76; --border:#e4e4e7; --bg:#f5f5f6; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:13px/1.5 "Inter Variable", Inter, system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing:antialiased; }
  main { max-width: 980px; margin: 32px auto; padding: 0 16px; }
  header { display:flex; align-items:center; gap:10px; margin-bottom:16px; }
  .logo { width:24px; height:24px; border-radius:6px; background:var(--accent); color:#fff; display:grid; place-items:center; font-weight:700; }
  h1 { font-size:15px; font-weight:600; margin:0; }
  .summary { margin-left:auto; color:var(--muted); }
  .panel { background:#fff; border:1px solid var(--border); border-radius:10px; overflow:hidden; }
  table { width:100%; border-collapse:collapse; }
  th { text-align:left; font-weight:500; color:var(--muted); padding:10px 14px; border-bottom:1px solid var(--border); background:#fafafa; }
  td { padding:10px 14px; border-bottom:1px solid #f1f1f3; vertical-align:top; }
  tr:last-child td { border-bottom:0; }
  a { color:var(--muted); text-decoration:none; } a:hover { color:var(--accent); }
  .muted { color:var(--muted); }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:8px; vertical-align:1px; }
  .dot.ok { background:#2f9e44; } .dot.degraded { background:#f0b400; } .dot.down { background:#e03131; } .dot.unknown { background:#a1a1aa; }
  .chip { display:inline-block; padding:0 6px; border-radius:4px; background:#f3f4fd; color:var(--accent); font-size:12px; }
  footer { margin-top:12px; color:var(--muted); font-size:12px; }
</style>
</head>
<body>
<main>
  <header>
    <span class="logo" aria-hidden="true">D</span>
    <h1>Data Town – Betreiber</h1>
    <span class="summary">${statuses.length} Instanzen · ${counts.ok} ok · ${counts.degraded} eingeschränkt · ${counts.down} nicht erreichbar</span>
  </header>
  <div class="panel">
    <table>
      <thead><tr><th>Zustand</th><th>Instanz</th><th>Version</th><th>Schema</th><th>Zuletzt erreichbar</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  <footer>Nur Gesundheit und Version, keine Kundendaten. Neueste Version: ${esc(latestVersion ?? "unbekannt")} · Betreiber-Sicht ${esc(ownVersion)} · aktualisiert sich jede Minute</footer>
</main>
</body>
</html>`;
}

function formatTime(iso: string | null): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "short", timeStyle: "medium" });
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
