import type { FastifyInstance } from "fastify";

/**
 * HTTPS-Pflicht (KONZEPT.md 11): Passwörter, Tokens und Inhalte gehen nie unverschlüsselt über das Netz.
 * Einzige Ausnahme ist der eigene Rechner (Entwicklung, Gesundheitsprüfung im Container).
 */

const MESSAGE = "Data Town ist nur über HTTPS erreichbar. Bitte die Adresse mit https:// öffnen.";
const ADMIN_HINT =
  "Für Admins: Die Domain in Coolify mit https:// eintragen. Ein eigener Proxy muss X-Forwarded-Proto: https mitschicken.";

/** Der eigene Rechner, ohne Port. IPv6 mit oder ohne eckige Klammern. */
export function isLoopbackHost(host: string): boolean {
  return /^(localhost|.+\.localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|\[::1\])$/i.test(host);
}

/**
 * Lehnt Anfragen ohne HTTPS ab. Keine Umleitung: Das macht der Proxy, wenn die Domain mit https:// eingetragen ist.
 * Fehlt sie dort, liefe eine Umleitung ins Leere. Muss als erster Hook registriert werden.
 */
export function requireHttps(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    if (request.protocol === "https" || isLoopbackHost(request.hostname)) return;
    void reply.code(403);
    if (request.headers.accept?.includes("text/html")) {
      await reply
        .type("text/html; charset=utf-8")
        .send(`<!doctype html><html lang="de"><meta charset="utf-8"><title>Nur über HTTPS</title><p>${MESSAGE}</p><p>${ADMIN_HINT}</p></html>`);
      return;
    }
    await reply.send({ error: "https_required", message: `${MESSAGE} ${ADMIN_HINT}` });
  });
}
