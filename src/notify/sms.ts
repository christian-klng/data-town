import type { SmsConfig } from "./settings.js";

/**
 * SMS über eine kleine Anbieter-Schnittstelle (KONZEPT.md, Abschnitt 9). In M5 gibt es nur seven.io (EU-Sitz),
 * weitere Anbieter kommen hinter derselben Schnittstelle dazu.
 */

export interface SmsProvider {
  /** Prüft den API-Schlüssel ohne Kosten (Kontostand). */
  check(): Promise<{ balance: number | null }>;
  send(to: string, text: string): Promise<void>;
}

export const SMS_PROVIDERS = { seven: "seven.io" } as const;

const SEVEN_URL = "https://gateway.seven.io/api";

/** Rückgabecodes von seven.io, die einen Fehler bedeuten (Auszug). */
const SEVEN_ERRORS: Record<string, string> = {
  "101": "Versand an mindestens einen Empfänger fehlgeschlagen",
  "201": "Absenderkennung ungültig",
  "202": "Empfängernummer ungültig",
  "301": "Empfänger fehlt",
  "305": "Text ungültig",
  "401": "Text zu lang",
  "402": "Sperre wegen Wiederholung",
  "403": "Tageslimit für diese Nummer erreicht",
  "500": "Guthaben reicht nicht",
  "600": "Versand beim Anbieter fehlgeschlagen",
  "900": "API-Schlüssel ungültig",
  "902": "API-Schlüssel ohne Recht für diesen Zugriff",
  "903": "Server-IP beim Anbieter nicht freigegeben",
};

export function createSmsProvider(config: SmsConfig, fetchImpl: typeof fetch = fetch): SmsProvider {
  const headers = { "X-Api-Key": config.apiKey, Accept: "application/json" };
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`${SEVEN_URL}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw new Error(`SMS-Anbieter nicht erreichbar: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = await response.text();
    if (response.status === 401 || response.status === 403) throw new Error(SEVEN_ERRORS["900"]!);
    if (!response.ok) throw new Error(`SMS-Anbieter antwortet mit ${response.status}.`);
    try {
      return JSON.parse(body) as unknown;
    } catch {
      // Ältere Antworten sind eine nackte Zahl (Kontostand) oder ein Rückgabecode.
      return body.trim();
    }
  };
  const codeError = (code: string) => new Error(SEVEN_ERRORS[code] ?? `Fehler beim SMS-Anbieter (Code ${code})`);

  return {
    async check() {
      const result = await call("/balance");
      if (typeof result === "number") return { balance: result };
      if (typeof result === "string") {
        if (SEVEN_ERRORS[result]) throw codeError(result);
        const amount = Number(result);
        if (Number.isFinite(amount)) return { balance: amount };
        throw new Error("Unerwartete Antwort des SMS-Anbieters.");
      }
      if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        const code = record.success ?? record.code;
        if (typeof code === "string" && SEVEN_ERRORS[code]) throw codeError(code);
        const amount = Number(record.amount ?? record.balance);
        return { balance: Number.isFinite(amount) ? amount : null };
      }
      throw new Error("Unerwartete Antwort des SMS-Anbieters.");
    },
    async send(to, text) {
      const result = await call("/sms", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ to, text, from: config.sender }).toString(),
      });
      const code = typeof result === "string" ? result : String((result as Record<string, unknown> | null)?.success ?? "");
      if (code !== "100") throw codeError(code || "?");
    },
  };
}
