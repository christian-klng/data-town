/**
 * Platz für neue Elemente auf einem Miro-Board, damit sie nichts verdecken. Positionen meinen bei Miro die Mitte eines
 * Elements: auf dem Board ab der Board-Mitte, in einem Rahmen ab dessen linker oberer Ecke.
 */

export interface Size {
  width: number;
  height: number;
}
export interface Placed {
  position?: { x?: number; y?: number };
  geometry?: { width?: number; height?: number };
}
export interface Point {
  x: number;
  y: number;
}

const GAP = 20;
const BOARD_GAP = 100;
const COLUMNS = 5;
/** Falls Miro zu einem Element keine Größe nennt. */
const FALLBACK = 200;

function boxOf(item: Placed) {
  const x = item.position?.x ?? 0;
  const y = item.position?.y ?? 0;
  const width = item.geometry?.width ?? FALLBACK;
  const height = item.geometry?.height ?? width;
  return { left: x - width / 2, right: x + width / 2, top: y - height / 2, bottom: y + height / 2 };
}

/** Rechts neben allem, was schon auf dem Board liegt, in Reihen zu höchstens fünf. */
export function besideContent(topLevel: Placed[], size: Size, count = 1): Point[] {
  const boxes = topLevel.map(boxOf);
  const left = boxes.length ? boxes.reduce((max, box) => Math.max(max, box.right), -Infinity) + BOARD_GAP : 0;
  const top = boxes.length ? boxes.reduce((min, box) => Math.min(min, box.top), Infinity) : 0;
  return Array.from({ length: count }, (_, index) => ({
    x: left + (index % COLUMNS) * (size.width + GAP) + size.width / 2,
    y: top + Math.floor(index / COLUMNS) * (size.height + GAP) + size.height / 2,
  }));
}

/** Freie Plätze in einem Rahmen, von links oben. null, wenn nicht alle hineinpassen. */
export function insideFrame(frame: Size, children: Placed[], size: Size, count = 1): Point[] | null {
  const taken = children.map(boxOf);
  const free: Point[] = [];
  for (let top = GAP; top + size.height <= frame.height; top += size.height + GAP) {
    for (let left = GAP; left + size.width <= frame.width; left += size.width + GAP) {
      if (taken.some((box) => box.left < left + size.width && box.right > left && box.top < top + size.height && box.bottom > top)) continue;
      free.push({ x: left + size.width / 2, y: top + size.height / 2 });
      if (free.length === count) return free;
    }
  }
  return null;
}

/** Lesereihenfolge: Reihen von oben nach unten, darin von links nach rechts. Leicht versetzte Elemente bleiben in einer Reihe. */
export function readingOrder<T extends Placed>(items: T[]): T[] {
  const sorted = items.map((item) => ({ item, box: boxOf(item) })).sort((a, b) => a.box.top - b.box.top);
  const rows: (typeof sorted)[] = [];
  for (const entry of sorted) {
    const first = rows.at(-1)?.[0]?.box;
    if (first && entry.box.top < (first.top + first.bottom) / 2) rows.at(-1)!.push(entry);
    else rows.push([entry]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.box.left - b.box.left).map((entry) => entry.item));
}
