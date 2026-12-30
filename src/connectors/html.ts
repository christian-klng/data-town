/**
 * Ersetzt HTML-Tags in einem Durchgang. Der Inhalt kommt von außen (Mails, Miro, Teams): Reguläre Ausdrücke über den
 * ganzen Text brauchen bei präparierten Mails quadratisch lange und halten so lange den ganzen Prozess an.
 * `skip`: Elemente, die samt Inhalt wegfallen.
 */
export function replaceTags(html: string, replace: (tag: string) => string, skip: readonly string[] = []): string {
  const closing = new Map<string, RegExp | null>(skip.map((name) => [name, new RegExp(`</${name}>`, "gi")]));
  let result = "";
  let position = 0;
  for (;;) {
    const start = html.indexOf("<", position);
    const end = start < 0 ? -1 : html.indexOf(">", start);
    if (end < 0) return result + html.slice(position);
    result += html.slice(position, start);
    position = end + 1;
    const tag = html.slice(start, position);
    const name = /^<([a-z]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const close = closing.get(name);
    if (close) {
      close.lastIndex = position;
      if (close.test(html)) {
        position = close.lastIndex;
        continue;
      }
      // Kein schließendes Tag mehr: nicht noch einmal danach suchen.
      closing.set(name, null);
    }
    result += tag === "<>" ? tag : replace(tag);
  }
}
