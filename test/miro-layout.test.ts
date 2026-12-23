import { describe, expect, it } from "vitest";
import { besideContent, insideFrame, readingOrder } from "../src/connectors/miro/layout.js";

const size = { width: 200, height: 230 };

describe("Platz auf Miro-Boards", () => {
  it("legt Neues rechts neben den Inhalt, in Reihen zu fünf", () => {
    expect(besideContent([], size)).toEqual([{ x: 100, y: 115 }]);
    const points = besideContent([{ position: { x: 0, y: 0 }, geometry: { width: 100, height: 100 } }, {}], size, 6);
    expect(points[0]).toEqual({ x: 100 + 100 + 100, y: -100 + 115 });
    expect(points[5]).toEqual({ x: points[0]!.x, y: points[0]!.y + 250 });
  });

  it("nimmt in einem Rahmen nur freie Plätze und nennt fehlenden Platz", () => {
    const frame = { width: 460, height: 270 };
    expect(insideFrame(frame, [], size, 2)).toEqual([{ x: 120, y: 135 }, { x: 340, y: 135 }]);
    expect(insideFrame(frame, [{ position: { x: 100, y: 100 }, geometry: { width: 50, height: 50 } }], size)).toEqual([{ x: 340, y: 135 }]);
    expect(insideFrame(frame, [], size, 3)).toBeNull();
    expect(insideFrame({ width: 0, height: 0 }, [], size)).toBeNull();
  });

  it("liest Reihen von oben nach unten, darin von links nach rechts, auch leicht versetzt", () => {
    const at = (id: string, x: number, y: number) => ({ id, position: { x, y }, geometry: { width: 100, height: 100 } });
    const items = [at("d", 200, 300), at("b", 300, 90), at("c", 0, 310), at("a", 100, 110)];
    expect(readingOrder(items).map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
    expect(readingOrder([])).toEqual([]);
  });
});
