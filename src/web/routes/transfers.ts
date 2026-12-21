import type { FastifyInstance, FastifyReply } from "fastify";
import { MAX_TRANSFER_BYTES } from "../../connectors/types.js";
import { redeemTransfer, TransferError, TRANSFER_PATH } from "../../mcp/transfers.js";
import type { AppDeps } from "../context.js";

/**
 * Einlösen der kurzlebigen Adressen (KONZEPT.md, Abschnitt 8, „Dateien über kurzlebige Adressen“):
 * GET /dateien/<token> lädt herunter, PUT /dateien/<token> lädt hoch. Ohne Anmeldung, das Token ist der Zugang.
 * Der Inhalt wird unverändert durchgereicht, jeder Typ ist erlaubt.
 */

const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof TransferError) return reply.code(error.status).send({ error: "transfer", message: error.message });
  throw error;
}

/** Dateiname für Content-Disposition, auch mit Umlauten (RFC 6266). */
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function registerTransferRoutes(app: FastifyInstance, deps: AppDeps): void {
  const route = `${TRANSFER_PATH}:token`;

  app.get<{ Params: { token: string } }>(route, async (request, reply) => {
    if (!TOKEN.test(request.params.token)) return reply.code(404).send({ error: "not_found" });
    try {
      const result = await redeemTransfer(deps, request.params.token, "download", request.ip);
      if (result.kind !== "download") throw new Error("unerwartet");
      return reply
        .header("content-type", result.contentType)
        .header("content-disposition", disposition(result.name))
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .send(Buffer.from(result.bytes));
    } catch (error) {
      return fail(reply, error);
    }
  });

  // Eigener Bereich: Jeder Inhaltstyp kommt unverändert als Bytes an, bis zur Höchstgröße.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_TRANSFER_BYTES }, (_request, body, done) => done(null, body));
    scope.put<{ Params: { token: string }; Body: Buffer | undefined }>(route, { bodyLimit: MAX_TRANSFER_BYTES }, async (request, reply) => {
      if (!TOKEN.test(request.params.token)) return reply.code(404).send({ error: "not_found" });
      const contentType = (request.headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim() || "application/octet-stream";
      try {
        const result = await redeemTransfer(deps, request.params.token, "upload", request.ip, {
          bytes: new Uint8Array(request.body ?? Buffer.alloc(0)),
          contentType,
        });
        if (result.kind !== "upload") throw new Error("unerwartet");
        return reply.code(201).send({ path: result.path, message: result.message });
      } catch (error) {
        return fail(reply, error);
      }
    });
  });
}
