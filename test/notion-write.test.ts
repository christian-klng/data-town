import { describe, expect, it } from "vitest";
import { contentBlocks, entryProperties, markdownBlocks, type WriteBlock, type WriteText } from "../src/connectors/notion/write.js";

/** ✏️ bei Notion: Markdown → Blöcke und Eigenschaften eines Eintrags. */

const data = (block: WriteBlock) => block[block.type] as { rich_text: WriteText[]; children?: WriteBlock[]; checked?: boolean; language?: string };
const textOf = (block: WriteBlock) => (data(block).rich_text ?? []).map((part) => part.text.content).join("");
const shape = (markdown: string) => markdownBlocks(markdown).map((block) => [block.type, textOf(block)]);

describe("Markdown als Notion-Blöcke", () => {
  it("kennt Überschriften, Absätze, Listen, Aufgaben, Zitate, Code und Linien", () => {
    expect(
      shape("# Eins\n#### Tief\nZeile a\nZeile b\n\nNeu\n- Punkt\n1. Erstens\n- [x] Fertig\n[ ] Offen\n> Zitat\n> weiter\n---\n```ts\nconst a = 1;\n\n# kein Titel\n```\nEnde"),
    ).toEqual([
      ["heading_1", "Eins"],
      ["heading_3", "Tief"],
      ["paragraph", "Zeile a\nZeile b"],
      ["paragraph", "Neu"],
      ["bulleted_list_item", "Punkt"],
      ["numbered_list_item", "Erstens"],
      ["to_do", "Fertig"],
      ["to_do", "Offen"],
      ["quote", "Zitat\nweiter"],
      ["divider", ""],
      ["code", "const a = 1;\n\n# kein Titel"],
      ["paragraph", "Ende"],
    ]);
    const [done, open] = markdownBlocks("- [x] a\n- [ ] b");
    expect([data(done!).checked, data(open!).checked]).toEqual([true, false]);
    expect(data(markdownBlocks("```ts\na\n```")[0]!).language).toBe("typescript");
    expect(data(markdownBlocks("```unbekannt\na\n```")[0]!).language).toBe("plain text");
  });

  it("hängt eingerückte Punkte unter den oberen Punkt und endet auch bei offenem Code", () => {
    const blocks = markdownBlocks("- a\n  - b\n    - c\n- d");
    expect(blocks.map(textOf)).toEqual(["a", "d"]);
    expect(data(blocks[0]!).children!.map(textOf)).toEqual(["b", "c"]);
    expect(shape("```\noffen")).toEqual([["code", "offen"]]);
    expect(shape("  \n\n")).toEqual([]);
  });

  it("setzt Fett, Code und Links, nur http(s)", () => {
    const parts = data(markdownBlocks("Ein **fettes** `wort` und [Link](https://a.test/x) [nein](javascript:x)")[0]!).rich_text;
    expect(parts.find((part) => part.text.content === "fettes")!.annotations).toEqual({ bold: true });
    expect(parts.find((part) => part.text.content === "wort")!.annotations).toEqual({ code: true });
    expect(parts.filter((part) => part.text.link).map((part) => part.text.link!.url)).toEqual(["https://a.test/x"]);
    expect(parts.at(-1)!.text.content).toContain("[nein](javascript:x)");
  });

  it("teilt lange Texte in Stücke bis 2000 Zeichen, ohne Emojis zu zerschneiden", () => {
    const text = `${"a".repeat(1999)}😀${"b".repeat(2500)}`;
    const parts = data(markdownBlocks(text)[0]!).rich_text;
    expect(parts.every((part) => part.text.content.length <= 2000 && !/[\uD800-\uDBFF]$/.test(part.text.content))).toBe(true);
    expect(parts.map((part) => part.text.content).join("")).toBe(text);
  });

  it("zählt Unterpunkte und Fußzeile mit und lehnt mehr als 100 Blöcke ganz ab", () => {
    const list = (count: number) => ["- oben", ...Array.from({ length: count - 1 }, (_, index) => `  - ${index}`)].join("\n");
    expect(textOf(contentBlocks(list(99), "Fußzeile").at(-1)!)).toBe("Fußzeile");
    expect(() => contentBlocks(list(100), "Fußzeile")).toThrow("100 Blöcke");
  });
});

describe("Eigenschaften eines Eintrags", () => {
  const schema = {
    Name: { type: "title", title: {} },
    Notiz: { type: "rich_text", rich_text: {} },
    Betrag: { type: "number", number: {} },
    Fällig: { type: "date", date: {} },
    Aktiv: { type: "checkbox", checkbox: {} },
    Mail: { type: "email", email: {} },
    Status: { type: "status", status: { options: [{ name: "Offen" }, { name: "Erledigt" }] } },
    Tags: { type: "multi_select", multi_select: { options: [{ name: "A" }, { name: "B" }] } },
    Zuständig: { type: "people", people: {} },
  };

  it("übersetzt die Werte nach dem Aufbau der Datenbank", () => {
    expect(entryProperties(schema, "ACME", { Betrag: "12.5", Fällig: "2026-12-31", Aktiv: false, Mail: "a@b.test", status: "offen", Tags: ["A", "b"] })).toEqual({
      Name: { title: [{ type: "text", text: { content: "ACME" } }] },
      Betrag: { number: 12.5 },
      Fällig: { date: { start: "2026-12-31" } },
      Aktiv: { checkbox: false },
      Mail: { email: "a@b.test" },
      Status: { status: { name: "Offen" } },
      Tags: { multi_select: [{ name: "A" }, { name: "B" }] },
    });
  });

  it("lehnt Unbekanntes ab und nennt, was möglich ist", () => {
    expect(() => entryProperties(schema, "x", { Status: "Neu" })).toThrow("Vorhanden: Offen, Erledigt");
    expect(() => entryProperties(schema, "x", { Farbe: "rot" })).toThrow("„Betrag“ (Zahl)");
    expect(() => entryProperties(schema, "x", { Zuständig: "Anna" })).toThrow("nicht setzen");
    expect(() => entryProperties(schema, "x", { Name: "y" })).toThrow("title");
    expect(() => entryProperties(schema, "x", { Fällig: "31.12.2026" })).toThrow("Datum");
    expect(() => entryProperties(schema, "x", { Betrag: "viel" })).toThrow("Zahl");
    expect(() => entryProperties(schema, "x", { constructor: "y" })).toThrow("gibt es nicht");
  });
});
