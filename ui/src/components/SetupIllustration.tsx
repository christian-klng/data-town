import { IconKey, IconMail, IconPlus, IconShieldLock, IconUser } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { HEALTH_COLORS, OFFICE, sourceIcon, type OfficeStyle } from "../city/CityMap";
import { HOUSE_D, HOUSE_W, iso, paintOrder, type Footprint, type P3 } from "../city/geometry";
import { T } from "../theme";

/**
 * Kleine, unbewegte Ausschnitte der Stadt für die Ersteinrichtung, einer pro Schritt.
 * Gleiche Projektion und Farben wie der Stadtplan, die Beschriftungen nutzen dieselben Chips (.dt-chip).
 */

const HEIGHT = 210;
/** Platz über dem höchsten Punkt für die Chips (Pixel, sie wachsen nicht mit). */
const CHIP_SPACE = 44;

type Health = "green" | "red";

interface SceneOffice {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  h: number;
  look: "norm" | "off";
  health?: Health;
  chip?: ReactNode;
}

interface SceneHouse {
  x: number;
  y: number;
  selected?: boolean;
  faded?: boolean;
  chip?: ReactNode;
}

interface SceneChip {
  at: P3;
  node: ReactNode;
}

interface Scene {
  label: string;
  offices: SceneOffice[];
  houses: SceneHouse[];
  trees: [number, number][];
  /** Datenleitungen von einem Haus zu einem Gebäude; durchgezogen bei ✏️, gestrichelt bei nur 👁. */
  links: { house: number; office: number; write: boolean }[];
  chips: SceneChip[];
}

const ROAD: [number, number] = [3.0, 3.9];

function Chip({ on, house, placeholder, children }: { on?: boolean; house?: boolean; placeholder?: boolean; children: ReactNode }) {
  const cls = ["dt-chip", on && "on", house && "house", placeholder && "placeholder"].filter(Boolean).join(" ");
  return <span className={cls}>{children}</span>;
}

interface You {
  name: string;
  initials: string | null;
}

function Person({ you, badge, icon, on }: { you: You; badge?: string; icon?: ReactNode; on?: boolean }) {
  return (
    <Chip house on={on}>
      <span className="dt-chip-avatar">{you.initials ?? <IconUser size={11} stroke={2.2} />}</span>
      {you.name}
      {icon}
      {badge && <span className="dt-chip-badge">{badge}</span>}
    </Chip>
  );
}

function Source({ kind, name }: { kind: string; name: string }) {
  return (
    <Chip>
      {sourceIcon(kind, 13)}
      {name}
    </Chip>
  );
}

/** Quellen stehen hinten rechts, Häuser vorn links: So nutzt der Ausschnitt die Breite statt der Höhe. */
const TREES: [number, number][] = [
  [0.9, 0.9], [2.2, 1.6], [1.0, 2.4], [3.0, 0.7], [9.2, 1.2], [9.4, 2.5], [6.4, 5.0], [8.4, 4.6], [-0.4, 5.0],
];

function scenes(you: You): Scene[] {
  return [
  {
    label: "Leerer Bauplatz der Stadt mit gestrichelten Gebäuden und dem Einrichtungscode",
    offices: [
      { x0: 4.4, y0: 0.9, x1: 6.4, y1: 2.6, h: 1.6, look: "off", chip: <Chip placeholder><IconPlus size={13} stroke={2} />Quelle anbinden</Chip> },
      { x0: 7.0, y0: 1.0, x1: 8.6, y1: 2.6, h: 1.2, look: "off" },
    ],
    houses: [
      { x: 1.0, y: 4.4, faded: true },
    ],
    trees: TREES,
    links: [],
    chips: [{ at: [4.2, 3.45, 0], node: <Chip on><IconKey size={13} stroke={2} />XXXX-XXXX-XXXX</Chip> }],
  },
  {
    label: "Ihr Haus als erster Admin, daneben ein Bauplatz für die erste Quelle",
    offices: [
      { x0: 5.0, y0: 0.9, x1: 7.2, y1: 2.6, h: 1.6, look: "off", chip: <Chip placeholder><IconPlus size={13} stroke={2} />Quelle anbinden</Chip> },
    ],
    houses: [
      { x: 1.4, y: 4.4, selected: true, chip: <Person on you={you} badge="Admin" /> },
      { x: 3.4, y: 4.4, faded: true },
    ],
    trees: TREES,
    links: [],
    chips: [],
  },
  {
    label: "Ihr Haus mit zweitem Faktor und Datenleitungen zu zwei Quellen",
    offices: [
      { x0: 4.0, y0: 0.9, x1: 5.9, y1: 2.6, h: 2.2, look: "norm", health: "green", chip: <Source kind="github" name="GitHub" /> },
      { x0: 6.6, y0: 1.0, x1: 8.3, y1: 2.6, h: 1.7, look: "norm", health: "green", chip: <Source kind="imap" name="Mail" /> },
    ],
    houses: [{ x: 1.2, y: 4.4, selected: true, chip: <Person on you={you} icon={<IconShieldLock size={13} stroke={2} />} /> }],
    trees: TREES,
    links: [
      { house: 0, office: 0, write: true },
      { house: 0, office: 1, write: false },
    ],
    chips: [],
  },
  {
    label: "Eine Quelle steht auf Rot, der Alarm geht per E-Mail an die Admins",
    offices: [
      { x0: 4.0, y0: 0.9, x1: 5.9, y1: 2.6, h: 2.2, look: "norm", health: "green", chip: <Source kind="github" name="GitHub" /> },
      { x0: 6.6, y0: 1.0, x1: 8.3, y1: 2.6, h: 1.7, look: "norm", health: "red", chip: <Source kind="imap" name="Mail" /> },
    ],
    houses: [{ x: 1.2, y: 4.4, chip: <Person you={you} badge="Admin" /> }],
    trees: TREES,
    links: [],
    chips: [
      {
        at: [3.7, 3.45, 0],
        node: (
          <Chip>
            <IconMail size={13} stroke={2} color={HEALTH_COLORS.red} />
            Alarm per E-Mail
          </Chip>
        ),
      },
    ],
  },
  ];
}

/** Illustration zum Schritt der Ersteinrichtung (0 bis 3). Mit Namen zeigt das eigene Haus ihn, sonst „Sie“. */
export function SetupIllustration({ step, name }: { step: number; name?: string }) {
  const trimmed = name?.trim() ?? "";
  const initials = trimmed
    .split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
  const first = trimmed.split(/\s+/)[0] ?? "";
  const scene = scenes({ name: first || "Sie", initials: initials || null })[step];
  if (!scene) return null;

  // Maßstab so, dass Gebäude, Häuser und Chips in die Höhe passen (höchstens 0,75 des Stadtplans).
  const extent: [number, number][] = [];
  for (const o of scene.offices) for (const x of [o.x0, o.x1]) for (const y of [o.y0, o.y1]) extent.push(iso(x, y, 0), iso(x, y, o.h + 0.9));
  for (const h of scene.houses) extent.push(iso(h.x, h.y + HOUSE_D + 0.6, 0), iso(h.x + 0.65, h.y + 0.55, 1.9 + 0.65));
  const xs = extent.map((p) => p[0]);
  const ys = extent.map((p) => p[1]);
  const K = Math.min(0.75, (HEIGHT - CHIP_SPACE - 16) / (Math.max(...ys) - Math.min(...ys)));
  const cx = ((Math.min(...xs) + Math.max(...xs)) / 2) * K;
  const cy = ((Math.min(...ys) + Math.max(...ys)) / 2) * K - CHIP_SPACE / 2;
  const raw = (x: number, y: number, z: number): [number, number] => {
    const [a, b] = iso(x, y, z);
    return [a * K, b * K];
  };
  const P = (x: number, y: number, z: number): [number, number] => {
    const [a, b] = raw(x, y, z);
    return [a - cx, b - cy];
  };
  const pts = (...points: P3[]) => points.map((p) => P(...p).map((v) => v.toFixed(1)).join(",")).join(" ");
  const poly = (key: string, points: P3[], fill: string, stroke = "none", sw = 0.8, extra: Record<string, string | number> = {}) => (
    <polygon key={key} points={pts(...points)} fill={fill} stroke={stroke} strokeWidth={sw} {...extra} />
  );
  const line = (key: string, a: P3, b: P3, stroke: string, sw = 0.8, extra: Record<string, string | number> = {}) => {
    const [x1, y1] = P(...a);
    const [x2, y2] = P(...b);
    return <line key={key} x1={x1} y1={y1} x2={x2} y2={y2} stroke={stroke} strokeWidth={sw} {...extra} />;
  };

  // ---- Boden: größer als der Ausschnitt, damit er ihn überall füllt ----
  const [g0, g1] = [-10, 20];
  const ground: ReactNode[] = [poly("ground", [[g0, g0, 0], [g1, g0, 0], [g1, g1, 0], [g0, g1, 0]], "#F4F4F5")];
  for (let v = g0 + 1; v < g1; v++) {
    ground.push(line(`gx${v}`, [v, g0, 0], [v, g1, 0], "#EAEAED", 0.6));
    ground.push(line(`gy${v}`, [g0, v, 0], [g1, v, 0], "#EAEAED", 0.6));
  }
  ground.push(poly("plot-a", [[3.6, 0.4, 0], [9.0, 0.4, 0], [9.0, 2.9, 0], [3.6, 2.9, 0]], "#FAFAFB", "#E4E4E7"));
  const [r0, r1] = ROAD;
  ground.push(poly("road", [[g0, r0, 0], [g1, r0, 0], [g1, r1, 0], [g0, r1, 0]], "#E2E2E6"));
  for (let x = g0; x < g1; x += 0.8) ground.push(line(`dash${x.toFixed(1)}`, [x, (r0 + r1) / 2, 0], [x + 0.4, (r0 + r1) / 2, 0], "#FFFFFF", 1.4));
  ground.push(line("kerb-a", [g0, r0, 0], [g1, r0, 0], "#FFFFFF", 1.6), line("kerb-b", [g0, r1, 0], [g1, r1, 0], "#FFFFFF", 1.6));

  // ---- Gebäude, Häuser, Bäume (von hinten nach vorn) ----
  const objects: { box: Footprint; node: ReactNode }[] = [];

  scene.offices.forEach((o, i) => {
    const style: OfficeStyle = OFFICE[o.look];
    const red = o.health === "red";
    const stroke = red ? HEALTH_COLORS.red : style.stroke;
    const dash = red ? "5 3" : style.dash;
    const sw = red ? 1.4 : style.sw;
    const { x0, y0, x1, y1, h } = o;
    const face = (k: string, p: P3[], fill: string) => poly(k, p, fill, stroke, sw, { strokeDasharray: dash, strokeLinejoin: "round" });
    const parts: ReactNode[] = [
      face("l", [[x0, y1, 0], [x1, y1, 0], [x1, y1, h], [x0, y1, h]], style.left),
      face("r", [[x1, y0, 0], [x1, y1, 0], [x1, y1, h], [x1, y0, h]], style.right),
      face("t", [[x0, y0, h], [x1, y0, h], [x1, y1, h], [x0, y1, h]], style.top),
    ];
    if (o.look === "norm") {
      for (let z = 0.55; z < h - 0.2; z += 0.55) {
        parts.push(line(`wz${z.toFixed(2)}a`, [x0, y1, z], [x1, y1, z], style.slot, 0.7));
        parts.push(line(`wz${z.toFixed(2)}b`, [x1, y0, z], [x1, y1, z], style.slot, 0.7));
      }
      for (let x = x0 + 0.35; x < x1 - 0.1; x += 0.35) parts.push(line(`wx${x.toFixed(2)}`, [x, y1, 0.2], [x, y1, h - 0.15], style.slot, 0.5));
      for (let y = y0 + 0.35; y < y1 - 0.1; y += 0.35) parts.push(line(`wy${y.toFixed(2)}`, [x1, y, 0.2], [x1, y, h - 0.15], style.slot, 0.5));
      const ex = (x0 + x1) / 2;
      parts.push(poly("door", [[ex - 0.25, y1, 0], [ex + 0.25, y1, 0], [ex + 0.25, y1, 0.45], [ex - 0.25, y1, 0.45]], "#71717A"));
    }
    objects.push({ box: { x0, y0, x1, y1 }, node: <g key={`office${i}`} opacity={style.op}>{parts}</g> });
  });

  scene.houses.forEach((house, i) => {
    const { x: x0, y: y0 } = house;
    const x1 = x0 + HOUSE_W;
    const y1 = y0 + HOUSE_D;
    const h = 0.75;
    const ym = (y0 + y1) / 2;
    const rh = h + 0.6;
    const sel = Boolean(house.selected);
    const roofL = sel ? "#FF8C61" : "#D4D4D8";
    const roofR = sel ? T.accent : "#BDBDC4";
    const roofStroke = sel ? "#C73700" : "#A1A1AA";
    objects.push({
      box: { x0, y0, x1: x1 + 0.05, y1: y1 + 0.12 },
      node: (
        <g key={`house${i}`} opacity={house.faded ? 0.45 : 1} strokeDasharray={house.faded ? "4 3" : undefined}>
          {poly("w1", [[x0, y1, 0], [x1, y1, 0], [x1, y1, h], [x0, y1, h]], "#FFFFFF", "#A1A1AA")}
          {poly("w2", [[x1, y0, 0], [x1, y1, 0], [x1, y1, h], [x1, ym, rh], [x1, y0, h]], "#EDEDF0", "#A1A1AA")}
          {poly("r1", [[x0, y0, h], [x1, y0, h], [x1, ym, rh], [x0, ym, rh]], roofR, roofStroke, 0.9)}
          {poly("r2", [[x0, ym, rh], [x1, ym, rh], [x1 + 0.05, y1 + 0.12, h - 0.06], [x0, y1 + 0.12, h - 0.06]], roofL, roofStroke, 0.9)}
          {poly("d", [[x0 + 0.25, y1, 0], [x0 + 0.5, y1, 0], [x0 + 0.5, y1, 0.48], [x0 + 0.25, y1, 0.48]], "#A1A1AA")}
          {poly("f1", [[x0 + 0.75, y1, 0.25], [x0 + 1.05, y1, 0.25], [x0 + 1.05, y1, 0.52], [x0 + 0.75, y1, 0.52]], "#E6E9FB", "#A1A1AA", 0.5)}
        </g>
      ),
    });
  });

  const occupied = [
    ...scene.offices.map((o) => ({ x0: o.x0 - 0.4, y0: o.y0 - 0.4, x1: o.x1 + 0.4, y1: o.y1 + 0.4 })),
    ...scene.houses.map((h) => ({ x0: h.x - 0.4, y0: h.y - 0.4, x1: h.x + HOUSE_W + 0.4, y1: h.y + HOUSE_D + 0.6 })),
  ];
  scene.trees
    .filter(([x, y]) => !occupied.some((b) => x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1))
    .forEach(([x, y]) => {
      const [a, b] = P(x, y, 0);
      const [c, d] = P(x, y, 0.55);
      objects.push({
        box: { x0: x, y0: y, x1: x, y1: y },
        node: (
          <g key={`tree${x}-${y}`}>
            <ellipse cx={a} cy={b} rx={10 * K} ry={5 * K} fill="#000" fillOpacity={0.05} />
            <line x1={a} y1={b} x2={c} y2={d} stroke="#B4B4BB" strokeWidth={2 * K} />
            <circle cx={c} cy={d - 6 * K} r={15 * K} fill="#D3DDD4" />
            <circle cx={c - 3 * K} cy={d - 11 * K} r={8 * K} fill="#E5ECE6" />
          </g>
        ),
      });
    });
  const painted = paintOrder(objects.map((object) => object.box)).map((i) => objects[i]!.node);

  // ---- Datenleitungen, Ampel-Marker, Beschriftungen ----
  const officeTop = (o: SceneOffice) => P((o.x0 + o.x1) / 2, (o.y0 + o.y1) / 2, o.h + 0.9);
  const houseTop = (h: SceneHouse) => P(h.x + 0.65, h.y + 0.55, 1.9);

  const links = scene.links.map((link, i) => {
    const [hx, hy] = houseTop(scene.houses[link.house]!);
    const [ox, oy] = officeTop(scene.offices[link.office]!);
    const mx = (hx + ox) / 2;
    const my = Math.min(hy, oy) - 60;
    return (
      <path
        key={`link${i}`}
        d={`M${hx.toFixed(1)},${hy.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${ox.toFixed(1)},${oy.toFixed(1)}`}
        fill="none"
        stroke={T.accent}
        strokeWidth={2.4}
        strokeLinecap="round"
        strokeDasharray={link.write ? "none" : "6 5"}
      />
    );
  });

  const marks = scene.offices.map((o, i) => {
    const [bx, by] = P((o.x0 + o.x1) / 2, (o.y0 + o.y1) / 2, o.h + 0.15);
    const [ox, oy] = officeTop(o);
    if (!o.health) {
      return o.look === "off" ? <circle key={`mark${i}`} cx={ox} cy={oy} r={7} fill="#FFFFFF" stroke="#C9C9CF" strokeWidth={1.5} strokeDasharray="3 2" /> : null;
    }
    const red = o.health === "red";
    return (
      <g key={`mark${i}`}>
        <line x1={bx} y1={by} x2={ox} y2={oy} stroke="#B4B4BB" strokeWidth={0.8} strokeDasharray="3 3" />
        <circle cx={ox} cy={oy} r={7} fill={red ? HEALTH_COLORS.red : "#FFFFFF"} stroke={red ? "#FFFFFF" : "#A1A1AA"} strokeWidth={red ? 3 : 1.5} />
        {!red && <circle cx={ox} cy={oy} r={3} fill={HEALTH_COLORS.green} />}
      </g>
    );
  });

  // Beschriftungen als HTML über der Zeichnung, wie im Stadtplan.
  const labels: { key: string; at: [number, number]; node: ReactNode }[] = [];
  scene.offices.forEach((o, i) => {
    if (!o.chip) return;
    const [x, y] = officeTop(o);
    labels.push({ key: `o${i}`, at: [x, y - 14 * K], node: o.chip });
  });
  scene.houses.forEach((h, i) => {
    if (!h.chip) return;
    const [x, y] = houseTop(h);
    labels.push({ key: `h${i}`, at: [x, y - 30 * K], node: h.chip });
  });
  scene.chips.forEach((chip, i) => labels.push({ key: `c${i}`, at: P(...chip.at), node: chip.node }));

  const W = 1400;
  const H = 700;
  return (
    <div className="dt-illu" role="img" aria-label={scene.label} style={{ height: HEIGHT }}>
      <div className="dt-illu-anchor">
        <svg width={W} height={H} viewBox={`${-W / 2} ${-H / 2} ${W} ${H}`} style={{ left: -W / 2, top: -H / 2 }} aria-hidden="true">
          {ground}
          {painted}
          {links}
          {marks}
        </svg>
        {labels.map((label) => (
          <div key={label.key} className="dt-illu-label" style={{ left: label.at[0], top: label.at[1] }} aria-hidden="true">
            {label.node}
          </div>
        ))}
      </div>
    </div>
  );
}
