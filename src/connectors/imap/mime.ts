import { randomUUID } from "node:crypto";
import PostalMime from "postal-mime";
import { UserFacingError } from "../types.js";
import { replaceTags } from "../html.js";

/** Lesen und Schreiben von Mails im Format RFC 5322 / MIME. */

export type ParsedMail = Awaited<ReturnType<typeof PostalMime.parse>>;
type Address = NonNullable<ParsedMail["from"]>;

export async function parseMail(source: Buffer | Uint8Array): Promise<ParsedMail> {
  return PostalMime.parse(source, { attachmentEncoding: "arraybuffer" });
}

export function formatAddress(address: Address | undefined): string {
  if (!address) return "–";
  if (address.group) return `${address.name}: ${address.group.map((member) => formatAddress(member)).join(", ")}`;
  return address.name ? `${address.name} <${address.address}>` : (address.address ?? "–");
}

export function formatAddresses(list: Address[] | undefined): string {
  return list && list.length ? list.map((address) => formatAddress(address)).join(", ") : "–";
}

/** Sehr einfache Umwandlung von HTML in lesbaren Text, für Mails ohne Textteil. */
export function htmlToText(html: string): string {
  const tag = (value: string) => (/^<(br\s*\/?|\/(p|div|tr|li|h[1-6]))>$/i.test(value) ? "\n" : /^<li\b/i.test(value) ? "• " : "");
  return replaceTags(html, tag, ["script", "style"])
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Formate, die als Text an die KI gehen. Alles andere nur mit Name, Typ und Größe. */
const TEXT_TYPES = [/^text\//, /^application\/(json|xml|csv|x-yaml|yaml|ics|x-sh)$/, /\+xml$/, /\+json$/];
const TEXT_EXTENSIONS = /\.(txt|md|csv|tsv|json|xml|html?|ics|vcf|ya?ml|log|ini|eml)$/i;

export function isTextLike(mimeType: string, filename: string | null): boolean {
  return TEXT_TYPES.some((pattern) => pattern.test(mimeType.toLowerCase())) || Boolean(filename && TEXT_EXTENSIONS.test(filename));
}

export function contentBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

// ---- Entwurf bauen -----------------------------------------------------------------------------------------------

/** Kodiert einen Kopfzeilen-Wert mit Umlauten als encoded-word (RFC 2047). */
export function encodeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  if (!/[^\x20-\x7e]/.test(clean)) return clean;
  // In Stücke teilen, damit kein encoded-word zu lang wird (ohne Zeichen zu zerschneiden).
  const parts: string[] = [];
  let current = "";
  for (const char of clean) {
    if (Buffer.byteLength(current + char, "utf8") > 45) {
      parts.push(current);
      current = "";
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts.map((part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`).join(" ");
}

const ADDRESS = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** "Name <a@b.de>" oder "a@b.de" prüfen und kodieren. */
export function encodeAddress(value: string): string {
  const text = value.trim();
  const match = /^(.*)<([^<>]+)>$/.exec(text);
  const address = (match ? match[2]! : text).trim();
  if (!ADDRESS.test(address)) throw new UserFacingError(`Ungültige E-Mail-Adresse: ${text.slice(0, 100)}`);
  const name = match ? match[1]!.trim().replace(/^"|"$/g, "") : "";
  if (!name) return address;
  const encoded = encodeHeader(name);
  return `${encoded === name && /[(),.:;<>@[\]\\"]/.test(name) ? `"${name.replace(/(["\\])/g, "\\$1")}"` : encoded} <${address}>`;
}

function wrapBase64(value: string): string {
  return value.replace(/.{1,76}/g, (line) => `${line}\r\n`);
}

export interface DraftInput {
  from: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string | null;
  references?: string | null;
  date?: Date;
}

/** Baut einen Entwurf als text/plain in UTF-8. Kein Versand: Er landet nur im Entwürfe-Ordner. */
export function buildDraft(input: DraftInput): { raw: Buffer; messageId: string } {
  const messageId = `<${randomUUID()}@data-town>`;
  const date = (input.date ?? new Date()).toUTCString().replace("GMT", "+0000");
  const headers = [
    ...(input.from ? [`From: ${encodeAddress(input.from)}`] : []),
    ...(input.to.length ? [`To: ${input.to.map(encodeAddress).join(", ")}`] : []),
    ...(input.cc.length ? [`Cc: ${input.cc.map(encodeAddress).join(", ")}`] : []),
    `Subject: ${encodeHeader(input.subject)}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "X-Data-Town: draft",
  ];
  const body = wrapBase64(Buffer.from(input.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64"));
  return { raw: Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}`, "utf8"), messageId };
}
