import { createServer, type Server } from "node:http";

/**
 * Nachgebauter SMS-Anbieter (seven.io): GET /api/balance und POST /api/sms mit X-Api-Key.
 * Antworten wie beim Anbieter: Rückgabecode "100" für angenommen, "900" für einen ungültigen Schlüssel.
 */

export const FAKE_SMS_KEY = "test-sms-key-only-for-tests";

export interface FakeSms {
  url: string;
  sent: { to: string; text: string; from: string }[];
  /** Rückgabecode für den nächsten Versand, z.B. "500" (kein Guthaben). */
  state: { sendCode: string };
  close(): Promise<void>;
}

export async function startFakeSms(): Promise<FakeSms> {
  const sent: FakeSms["sent"] = [];
  const state = { sendCode: "100" };
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    request.on("end", () => {
      const json = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.headers["x-api-key"] !== FAKE_SMS_KEY) return json(200, { success: "900" });
      if (request.method === "GET" && request.url === "/api/balance") return json(200, { amount: 12.5, currency: "EUR" });
      if (request.method === "POST" && request.url === "/api/sms") {
        const params = new URLSearchParams(raw);
        if (state.sendCode !== "100") return json(200, { success: state.sendCode, messages: [] });
        sent.push({ to: params.get("to") ?? "", text: params.get("text") ?? "", from: params.get("from") ?? "" });
        return json(200, { success: "100", balance: 12.4, messages: [{ id: String(sent.length), success: true, error: null }] });
      }
      json(404, { success: "404" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return {
    url,
    sent,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Leitet Aufrufe an seven.io zum nachgebauten Anbieter um. */
export function fetchViaSms(fake: FakeSms): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return fetch(url.replace("https://gateway.seven.io", fake.url), init);
  };
}
