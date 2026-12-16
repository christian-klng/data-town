/**
 * Geometrie der Stadt (nach der Referenz im UI-Konzept, city.py).
 * Isometrische Projektion, Raster in Kacheln. Die Stadt besteht aus Blöcken nebeneinander:
 * oben Bürogebäude (Quellen), unten Wohnhäuser (Personen), dazwischen eine Straße.
 * Bauplätze kommen aus einer festen Liste und werden der Reihe nach vergeben. Reicht die Liste nicht,
 * wächst die Stadt um einen Block nach rechts. Gespeichert wird dafür nichts.
 */

export const S = 46;
const C30 = Math.cos(Math.PI / 6);

export type Point = [number, number];
export type P3 = [number, number, number];

export interface Footprint {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Layout {
  mx: number;
  my: number;
  blocks: number;
  /** Vertikale Straßen: x-Anfang. Breite 1. */
  roadsX: number[];
  roadY: [number, number];
  plots: Footprint[];
  offices: Footprint[];
  houses: Point[];
  trees: Point[];
  pond: { cx: number; cy: number; rx: number; ry: number } | null;
}

export const MY = 12;
export const ROAD_Y: [number, number] = [6.2, 7.2];
export const HOUSE_W = 1.3;
export const HOUSE_D = 1.1;

function blockStart(b: number): number {
  return b === 0 ? 0 : 9 * b;
}

function officeLots(b: number): Footprint[] {
  const x = blockStart(b);
  const rel =
    b === 0
      ? [
          [1.4, 1.6, 4.2, 4.6],
          [5.0, 1.2, 6.8, 3.0],
          [5.0, 3.7, 6.8, 5.4],
        ]
      : [
          [1.0, 3.0, 5.2, 5.4],
          [3.4, 0.9, 5.4, 2.5],
          [1.0, 0.9, 2.8, 2.5],
        ];
  return rel.map(([x0, y0, x1, y1]) => ({ x0: x0! + x, y0: y0!, x1: x1! + x, y1: y1! }));
}

function houseLots(b: number): Point[] {
  const x = blockStart(b);
  const rel: Point[] =
    b === 0
      ? [
          [1.2, 8.1],
          [4.4, 8.1],
          [2.8, 10.1],
          [6.0, 10.1],
          [0.4, 10.1],
        ]
      : b === 1
        ? [
            [0.5, 8.0],
            [5.2, 8.0],
            [0.5, 10.2],
            [5.2, 10.2],
          ]
        : [
            [0.6, 8.1],
            [3.0, 8.1],
            [1.8, 10.1],
            [4.2, 10.1],
            [5.4, 8.1],
          ];
  return rel.map(([hx, hy]) => [hx + x, hy]);
}

/** Bäume der Referenz für Block 0 und 1; ab Block 2 wiederholt sich Block 1. */
const TREES_0: Point[] = [
  [6.6, 4.4], [7.3, 4.9], [3.0, 5.4], [1.0, 4.9], [0.6, 7.9], [1.1, 10.8], [3.6, 11.0], [4.3, 8.1], [7.1, 8.4],
  [7.2, 10.9], [0.5, 5.6], [7.6, 0.5],
];
const TREES_1: Point[] = [
  [10.3, 1.0], [11.2, 1.2], [13.4, 7.8], [12.0, 11.3], [9.8, 10.7], [14.8, 7.9], [15.2, 11.0], [14.6, 9.3],
  [15.4, 0.6], [9.9, 5.4], [15.3, 5.4],
];

function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const longest = Math.max(...lists.map((list) => list.length));
  for (let i = 0; i < longest; i++) for (const list of lists) if (i < list.length) out.push(list[i]!);
  return out;
}

function inside(point: Point, box: Footprint, margin: number): boolean {
  return point[0] > box.x0 - margin && point[0] < box.x1 + margin && point[1] > box.y0 - margin && point[1] < box.y1 + margin;
}

export function cityLayout(officeCount: number, houseCount: number): Layout {
  let blocks = 2;
  const capacity = (n: number) => ({
    offices: 3 * n,
    houses: Array.from({ length: n }, (_, b) => houseLots(b).length).reduce((a, c) => a + c, 0),
  });
  while (capacity(blocks).offices < officeCount || capacity(blocks).houses < houseCount) blocks++;

  const allOffices = interleave(Array.from({ length: blocks }, (_, b) => officeLots(b)));
  const allHouses = interleave(Array.from({ length: blocks }, (_, b) => houseLots(b)));
  const offices = allOffices.slice(0, officeCount);
  const houses = allHouses.slice(0, houseCount);
  const mx = blockStart(blocks - 1) + 7;

  const plots: Footprint[] = Array.from({ length: blocks }, (_, b) =>
    b === 0 ? { x0: 0.8, y0: 0.8, x1: 7.4, y1: 5.8 } : { x0: blockStart(b) + 0.6, y0: 0.8, x1: blockStart(b) + 6.2, y1: 5.8 },
  );

  const pond = { cx: 12.3, cy: 9.6, rx: 1.1, ry: 0.8 };
  const houseBoxes = houses.map(([hx, hy]) => ({ x0: hx - 0.3, y0: hy - 0.2, x1: hx + HOUSE_W + 0.3, y1: hy + HOUSE_D + 0.6 }));
  const taken = [...offices, ...houseBoxes];
  const trees: Point[] = [];
  for (let b = 0; b < blocks; b++) {
    const base = b === 0 ? TREES_0 : TREES_1.map(([tx, ty]): Point => [tx + 9 * (b - 1), ty]);
    for (const tree of base) if (!taken.some((box) => inside(tree, box, 0.35))) trees.push(tree);
  }

  return {
    mx,
    my: MY,
    blocks,
    roadsX: Array.from({ length: blocks - 1 }, (_, i) => blockStart(i + 1) - 1),
    roadY: ROAD_Y,
    plots,
    offices,
    houses,
    trees,
    pond,
  };
}

/** Bildschirmkoordinaten (ohne Verschiebung). */
export function iso(x: number, y: number, z: number): Point {
  return [(x - y) * C30 * S, (x + y) * 0.5 * S - z * S];
}

export interface Frame {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

/** Rahmen um Boden, Gebäude und Beschriftungen (die Chips brauchen oben Platz). */
export function frameOf(layout: Layout, heights: number[]): Frame {
  const points: Point[] = [];
  for (const x of [0, layout.mx]) for (const y of [0, layout.my]) for (const z of [-0.5, 0]) points.push(iso(x, y, z));
  layout.offices.forEach((o, i) => {
    const [a, b] = iso((o.x0 + o.x1) / 2, (o.y0 + o.y1) / 2, (heights[i] ?? 2) + 0.9);
    points.push([a, b - 50]);
  });
  for (const [hx, hy] of layout.houses) {
    const [a, b] = iso(hx + 0.65, hy + 0.55, 1.9);
    points.push([a, b - 64]);
  }
  const xs = points.map((c) => c[0]);
  const ys = points.map((c) => c[1]);
  const minX = Math.min(...xs) - 70;
  const minY = Math.min(...ys) - 12;
  return { minX, minY, width: Math.max(...xs) + 70 - minX, height: Math.max(...ys) + 12 - minY };
}

export function projector(frame: Frame) {
  const P = (x: number, y: number, z: number): Point => {
    const [a, b] = iso(x, y, z);
    return [a - frame.minX, b - frame.minY];
  };
  const pts = (...points: P3[]) =>
    points
      .map((p) => P(...p))
      .map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`)
      .join(" ");
  const bbox = (points: P3[]) => {
    const projected = points.map((p) => P(...p));
    const xs = projected.map((p) => p[0]);
    const ys = projected.map((p) => p[1]);
    return { left: Math.min(...xs), top: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  };
  return { P, pts, bbox };
}

/**
 * Zeichenreihenfolge für alles, was auf dem Boden steht (Grundriss als Rechteck, ein Baum als Punkt).
 * A steht hinter B, wenn A auf der x- oder y-Achse endet, bevor B anfängt. Ein einzelner Schlüssel wie x + y
 * reicht dafür nicht: Ein Baum vor einem breiten Gebäude hat oft eine kleinere Summe als dessen vordere Ecke.
 * Liefert die Indizes von hinten nach vorn; wo die Regel nichts sagt, entscheidet die Mitte (x + y).
 */
export function paintOrder(boxes: Footprint[]): number[] {
  const n = boxes.length;
  const behind = (a: Footprint, b: Footprint) => a.x1 <= b.x0 || a.y1 <= b.y0;
  const depth = boxes.map((b) => b.x0 + b.x1 + b.y0 + b.y1);
  const inFront: number[][] = boxes.map(() => []);
  const waitingFor = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j && behind(boxes[i]!, boxes[j]!) && !behind(boxes[j]!, boxes[i]!)) {
        inFront[i]!.push(j);
        waitingFor[j]!++;
      }
    }
  }
  const done = new Array<boolean>(n).fill(false);
  const order: number[] = [];
  const pick = (free: boolean) => {
    let next = -1;
    for (let i = 0; i < n; i++) {
      if (done[i] || (free && waitingFor[i]! > 0)) continue;
      if (next < 0 || depth[i]! < depth[next]!) next = i;
    }
    return next;
  };
  while (order.length < n) {
    // Ohne freien Kandidaten (sollte bei Rechtecken nicht vorkommen) das Hinterste nehmen.
    let next = pick(true);
    if (next < 0) next = pick(false);
    done[next] = true;
    order.push(next);
    for (const j of inFront[next]!) waitingFor[j]!--;
  }
  return order;
}

/** Gebäudehöhe wächst logarithmisch mit der Zahl der Objekte. */
export function officeHeight(objectCount: number): number {
  return Math.min(5.2, 1.8 + 0.7 * Math.log2(1 + objectCount));
}
