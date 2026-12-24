/** Kleines XML-Lesen für Antworten von WebDAV (Nextcloud) und EWS (Exchange). Kein allgemeiner Parser. */

export interface XmlNode {
  name: string;
  local: string;
  children: XmlNode[];
  text: string;
  attributes: Record<string, string>;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#root", local: "#root", children: [], text: "", attributes: {} };
  const stack: XmlNode[] = [root];
  const pattern = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s>/!?]+)([^>]*?)(\/?)>|([^<]+)/g;
  for (const match of xml.matchAll(pattern)) {
    const top = stack[stack.length - 1]!;
    if (match[1] !== undefined) top.text += match[1];
    else if (match[2] !== undefined) {
      if (stack.length > 1) stack.pop();
    } else if (match[3] !== undefined) {
      const name = match[3];
      const node: XmlNode = { name, local: name.includes(":") ? name.slice(name.indexOf(":") + 1) : name, children: [], text: "", attributes: {} };
      for (const attribute of (match[4] ?? "").matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attributes[attribute[1]!] = decodeEntities(attribute[2] ?? attribute[3] ?? "");
      top.children.push(node);
      if (!match[5]) stack.push(node);
    } else if (match[6] !== undefined) top.text += decodeEntities(match[6]);
  }
  return root;
}

export function child(node: XmlNode | undefined, local: string): XmlNode | undefined {
  return node?.children.find((candidate) => candidate.local === local);
}

export function all(node: XmlNode, local: string): XmlNode[] {
  const found: XmlNode[] = [];
  const visit = (current: XmlNode) => {
    for (const next of current.children) {
      if (next.local === local) found.push(next);
      else visit(next);
    }
  };
  visit(node);
  return found;
}

/** Text eines direkten Kindes, ohne Rand. */
export function textOf(node: XmlNode | undefined, local: string): string {
  return child(node, local)?.text.trim() ?? "";
}

/** Text für Elemente und Attribute. Zeichen, die XML 1.0 nicht kennt, fallen weg. */
export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
