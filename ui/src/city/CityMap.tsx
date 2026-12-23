import { IconBrandGithub, IconBrandNotion, IconBrandTeams, IconCloud, IconDatabase, IconLayoutBoard, IconMail, IconPlus } from "@tabler/icons-react";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CitySource, Resident } from "../api";
import { cityLayout, frameOf, HOUSE_D, HOUSE_W, officeHeight, paintOrder, projector, type Footprint, type P3 } from "./geometry";

/** Die Stadt als SVG mit Chips und Klickflächen darüber. Farben: Aussehen „Linear hell“. */

/** Akzentfarbe (Orange von ai up), wie T.accent in theme.ts. */
const AC = "#E94100";
export const HEALTH_COLORS = { green: "#4CB782", yellow: "#F2C94C", red: "#EB5757" } as const;

export const OFFICE = {
  norm: { top: "#FFFFFF", left: "#F4F4F6", right: "#E6E6EA", stroke: "#A1A1AA", slot: "#DCDCE1", sw: 0.9, dash: "none", op: 1 },
  sel: { top: "#FFF4EF", left: "#FFE6DB", right: "#FFCDB8", stroke: AC, slot: "#FFFFFF", sw: 1.8, dash: "none", op: 1 },
  off: { top: "#FBFBFB", left: "#F7F7F8", right: "#F0F0F2", stroke: "#C9C9CF", slot: "#F4F4F5", sw: 0.9, dash: "4 3", op: 0.7 },
};
export type OfficeStyle = (typeof OFFICE)["norm"];

export type Access = "none" | "read" | "write";

export function sourceIcon(kind: string, size: number, stroke = 1.9): ReactNode {
  if (kind === "github") return <IconBrandGithub size={size} stroke={stroke} />;
  if (kind === "imap") return <IconMail size={size} stroke={stroke} />;
  if (kind === "nextcloud") return <IconCloud size={size} stroke={stroke} />;
  if (kind === "notion") return <IconBrandNotion size={size} stroke={stroke} />;
  if (kind === "miro") return <IconLayoutBoard size={size} stroke={stroke} />;
  if (kind === "teams") return <IconBrandTeams size={size} stroke={stroke} />;
  return <IconDatabase size={size} stroke={stroke} />;
}

export interface CityMapProps {
  sources: CitySource[];
  residents: Resident[];
  showPlaceholder: boolean;
  selectedSourceId: string | null;
  selectedPersonId: string | null;
  /** Zugriff der gewählten Person je Quelle. */
  access: Map<string, Access>;
  /** Globaler Not-Aus: alle Datenleitungen grau. */
  globalStop?: boolean;
  onPickSource: (id: string) => void;
  onPickPerson: (id: string) => void;
  onAddSource: () => void;
  addingSource: boolean;
}

export function CityMap(props: CityMapProps) {
  const { sources, residents, showPlaceholder, selectedSourceId, selectedPersonId, access } = props;
  const officeCount = sources.length + (showPlaceholder ? 1 : 0);
  const layout = useMemo(() => cityLayout(officeCount, residents.length), [officeCount, residents.length]);
  const heights = useMemo(
    () => [...sources.map((source) => officeHeight(source.objectTotal ?? source.objects.length)), ...(showPlaceholder ? [1.4] : [])],
    [sources, showPlaceholder],
  );
  const frame = useMemo(() => frameOf(layout, heights), [layout, heights]);
  const { P, pts, bbox } = useMemo(() => projector(frame), [frame]);

  // Maßstab: Die Stadt passt in die Fläche unter der Kopfzeile, wird aber nicht größer als 1:1.
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 1200, height: 800 });
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const top = 46;
  const scale = Math.min(1, (size.width - 24) / frame.width, (size.height - top - 16) / frame.height);
  const offsetX = (size.width - frame.width * scale) / 2;
  const offsetY = top + Math.max(8, (size.height - top - frame.height * scale) / 2);
  const screen = ([x, y]: [number, number]) => [offsetX + x * scale, offsetY + y * scale] as const;
  // Beschriftungen schrumpfen mit, aber weniger als die Stadt, damit sie lesbar bleiben.
  const chipScale = Math.max(0.8, Math.min(1, scale + 0.15));
  const chipTransform = `scale(${chipScale}) translate(-50%, -100%)`;

  const personSelected = selectedPersonId !== null;

  // ---- Boden ----
  const { mx, my, roadY } = layout;
  const ground: ReactNode[] = [];
  const poly = (key: string, points: P3[], fill: string, stroke = "none", sw = 0.8, extra: Record<string, string | number> = {}) => (
    <polygon key={key} points={pts(...points)} fill={fill} stroke={stroke} strokeWidth={sw} {...extra} />
  );
  const line = (key: string, a: P3, b: P3, stroke: string, sw = 0.8, extra: Record<string, string | number> = {}) => {
    const [x1, y1] = P(...a);
    const [x2, y2] = P(...b);
    return <line key={key} x1={x1} y1={y1} x2={x2} y2={y2} stroke={stroke} strokeWidth={sw} {...extra} />;
  };
  ground.push(poly("slab-front", [[0, my, 0], [mx, my, 0], [mx, my, -0.5], [0, my, -0.5]], "#E4E4E7", "#D4D4D8"));
  ground.push(poly("slab-right", [[mx, 0, 0], [mx, my, 0], [mx, my, -0.5], [mx, 0, -0.5]], "#DADADF", "#D4D4D8"));
  ground.push(poly("ground", [[0, 0, 0], [mx, 0, 0], [mx, my, 0], [0, my, 0]], "#F4F4F5"));
  for (let x = 1; x < mx; x++) ground.push(line(`gx${x}`, [x, 0, 0], [x, my, 0], "#EAEAED", 0.6));
  for (let y = 1; y < my; y++) ground.push(line(`gy${y}`, [0, y, 0], [mx, y, 0], "#EAEAED", 0.6));
  const [ry0, ry1] = roadY;
  ground.push(poly("road-ew", [[0, ry0, 0], [mx, ry0, 0], [mx, ry1, 0], [0, ry1, 0]], "#E2E2E6"));
  for (const rx of layout.roadsX) {
    ground.push(poly(`road-ns${rx}`, [[rx, 0, 0], [rx + 1, 0, 0], [rx + 1, my, 0], [rx, my, 0]], "#E2E2E6"));
    ground.push(poly(`cross${rx}`, [[rx, ry0, 0], [rx + 1, ry0, 0], [rx + 1, ry1, 0], [rx, ry1, 0]], "#DADADE"));
  }
  const nearCrossing = (x: number) => layout.roadsX.some((rx) => rx - 0.3 < x && x < rx + 1.1);
  for (let x = 0; x + 0.4 <= mx; x += 0.8) {
    if (nearCrossing(x)) continue;
    ground.push(line(`dash-ew${x.toFixed(1)}`, [x, (ry0 + ry1) / 2, 0], [x + 0.4, (ry0 + ry1) / 2, 0], "#FFFFFF", 1.4));
  }
  for (const rx of layout.roadsX) {
    for (let y = 0; y + 0.4 <= my; y += 0.8) {
      if (ry0 - 0.3 < y && y < ry1 + 0.1) continue;
      ground.push(line(`dash-ns${rx}-${y.toFixed(1)}`, [rx + 0.5, y, 0], [rx + 0.5, y + 0.4, 0], "#FFFFFF", 1.4));
    }
  }
  // Bordsteine
  const xStops = [0, ...layout.roadsX.flatMap((rx) => [rx, rx + 1]), mx];
  for (let i = 0; i + 1 < xStops.length; i += 2) {
    ground.push(line(`kerb-a${i}`, [xStops[i]!, ry0, 0], [xStops[i + 1]!, ry0, 0], "#FFFFFF", 1.6));
    ground.push(line(`kerb-b${i}`, [xStops[i]!, ry1, 0], [xStops[i + 1]!, ry1, 0], "#FFFFFF", 1.6));
  }
  for (const rx of layout.roadsX) {
    for (const x of [rx, rx + 1]) {
      ground.push(line(`kerb-n${x}`, [x, 0, 0], [x, ry0, 0], "#FFFFFF", 1.6));
      ground.push(line(`kerb-s${x}`, [x, ry1, 0], [x, my, 0], "#FFFFFF", 1.6));
    }
  }
  layout.plots.forEach((plot, i) =>
    ground.push(poly(`plot${i}`, [[plot.x0, plot.y0, 0], [plot.x1, plot.y0, 0], [plot.x1, plot.y1, 0], [plot.x0, plot.y1, 0]], "#FAFAFB", "#E4E4E7")),
  );
  if (layout.pond) {
    const { cx, cy, rx, ry } = layout.pond;
    const ring: P3[] = Array.from({ length: 16 }, (_, t) => [cx + rx * Math.cos((t / 16) * 2 * Math.PI), cy + ry * Math.sin((t / 16) * 2 * Math.PI), 0]);
    ground.push(poly("pond", ring, "#E6E9FB", "#C9CEF4", 1));
  }

  // ---- Gebäude, Häuser, Bäume (von hinten nach vorn) ----
  const objects: { box: Footprint; node: ReactNode }[] = [];

  const office = (key: string, fp: Footprint, h: number, style: OfficeStyle, red: boolean, placeholder: boolean) => {
    const { x0, y0, x1, y1 } = fp;
    const stroke = red ? HEALTH_COLORS.red : style.stroke;
    const dash = red ? "5 3" : style.dash;
    const sw = red ? Math.max(1.4, style.sw) : style.sw;
    const parts: ReactNode[] = [];
    const face = (k: string, p: P3[], fill: string) => poly(k, p, fill, stroke, sw, { strokeDasharray: dash, strokeLinejoin: "round" });
    parts.push(face("l", [[x0, y1, 0], [x1, y1, 0], [x1, y1, h], [x0, y1, h]], style.left));
    parts.push(face("r", [[x1, y0, 0], [x1, y1, 0], [x1, y1, h], [x1, y0, h]], style.right));
    parts.push(face("t", [[x0, y0, h], [x1, y0, h], [x1, y1, h], [x0, y1, h]], style.top));
    if (!placeholder) {
      for (let z = 0.55; z < h - 0.2; z += 0.55) {
        parts.push(line(`wz${z.toFixed(2)}a`, [x0, y1, z], [x1, y1, z], style.slot, 0.7));
        parts.push(line(`wz${z.toFixed(2)}b`, [x1, y0, z], [x1, y1, z], style.slot, 0.7));
      }
      for (let x = x0 + 0.35; x < x1 - 0.1; x += 0.35) parts.push(line(`wx${x.toFixed(2)}`, [x, y1, 0.2], [x, y1, h - 0.15], style.slot, 0.5));
      for (let y = y0 + 0.35; y < y1 - 0.1; y += 0.35) parts.push(line(`wy${y.toFixed(2)}`, [x1, y, 0.2], [x1, y, h - 0.15], style.slot, 0.5));
      const ex = (x0 + x1) / 2;
      parts.push(poly("door", [[ex - 0.25, y1, 0], [ex + 0.25, y1, 0], [ex + 0.25, y1, 0.45], [ex - 0.25, y1, 0.45]], "#71717A"));
      const rx0 = x0 + (x1 - x0) * 0.25;
      const ry0 = y0 + (y1 - y0) * 0.25;
      const rx1 = rx0 + 0.6;
      const ry1 = ry0 + 0.6;
      const rh = h + 0.35;
      parts.push(face("ul", [[rx0, ry1, h], [rx1, ry1, h], [rx1, ry1, rh], [rx0, ry1, rh]], style.left));
      parts.push(face("ur", [[rx1, ry0, h], [rx1, ry1, h], [rx1, ry1, rh], [rx1, ry0, rh]], style.right));
      parts.push(face("ut", [[rx0, ry0, rh], [rx1, ry0, rh], [rx1, ry1, rh], [rx0, ry1, rh]], style.top));
    }
    return (
      <g key={key} opacity={style.op}>
        {parts}
      </g>
    );
  };

  const officeTops: [number, number][] = [];
  const officeBoxes: ReturnType<typeof bbox>[] = [];
  const officeEntries = [...sources.map((source) => ({ source })), ...(showPlaceholder ? [{ source: null }] : [])];
  officeEntries.forEach(({ source }, i) => {
    const fp = layout.offices[i]!;
    const h = heights[i]!;
    const selected = source !== null && source.id === selectedSourceId;
    const style = source === null ? OFFICE.off : selected ? OFFICE.sel : personSelected && access.get(source.id) === "none" ? OFFICE.off : OFFICE.norm;
    objects.push({
      box: fp,
      node: office(source?.id ?? "placeholder", fp, h, style, source?.health === "red" && !selected, source === null),
    });
    officeTops.push(P((fp.x0 + fp.x1) / 2, (fp.y0 + fp.y1) / 2, h + 0.9));
    officeBoxes.push(bbox([fp.x0, fp.x1].flatMap((x) => [fp.y0, fp.y1].flatMap((y) => [0, h + 0.4].map((z): P3 => [x, y, z])))));
  });

  const houseTops: [number, number][] = [];
  const houseBoxes: ReturnType<typeof bbox>[] = [];
  residents.forEach((resident, i) => {
    const [x0, y0] = layout.houses[i]!;
    const x1 = x0 + HOUSE_W;
    const y1 = y0 + HOUSE_D;
    const h = 0.75;
    const ym = (y0 + y1) / 2;
    const rh = h + 0.6;
    const selected = resident.id === selectedPersonId;
    const roofL = selected ? "#FF8C61" : "#D4D4D8";
    const roofR = selected ? AC : "#BDBDC4";
    const roofStroke = selected ? "#C73700" : "#A1A1AA";
    // Mit Zaun (z1, z2) und Dachüberstand.
    objects.push({
      box: { x0, y0, x1: x1 + 0.3, y1: y1 + 0.6 },
      node: (
        <g key={`house-${resident.id}`} opacity={resident.active ? 1 : 0.45}>
          {poly("w1", [[x0, y1, 0], [x1, y1, 0], [x1, y1, h], [x0, y1, h]], "#FFFFFF", "#A1A1AA")}
          {poly("w2", [[x1, y0, 0], [x1, y1, 0], [x1, y1, h], [x1, ym, rh], [x1, y0, h]], "#EDEDF0", "#A1A1AA")}
          {poly("r1", [[x0, y0, h], [x1, y0, h], [x1, ym, rh], [x0, ym, rh]], roofR, roofStroke, 0.9)}
          {poly("r2", [[x0, ym, rh], [x1, ym, rh], [x1 + 0.05, y1 + 0.12, h - 0.06], [x0, y1 + 0.12, h - 0.06]], roofL, roofStroke, 0.9)}
          {poly("d", [[x0 + 0.25, y1, 0], [x0 + 0.5, y1, 0], [x0 + 0.5, y1, 0.48], [x0 + 0.25, y1, 0.48]], "#A1A1AA")}
          {poly("f1", [[x0 + 0.75, y1, 0.25], [x0 + 1.05, y1, 0.25], [x0 + 1.05, y1, 0.52], [x0 + 0.75, y1, 0.52]], "#E6E9FB", "#A1A1AA", 0.5)}
          {poly("f2", [[x1, y0 + 0.3, 0.25], [x1, y0 + 0.6, 0.25], [x1, y0 + 0.6, 0.52], [x1, y0 + 0.3, 0.52]], "#E6E9FB", "#A1A1AA", 0.5)}
          {line("z1", [x0 - 0.3, y1 + 0.6, 0.18], [x1 + 0.3, y1 + 0.6, 0.18], "#D4D4D8", 0.9)}
          {line("z2", [x1 + 0.3, y0 - 0.2, 0.18], [x1 + 0.3, y1 + 0.6, 0.18], "#D4D4D8", 0.9)}
        </g>
      ),
    });
    houseTops.push(P(x0 + 0.65, y0 + 0.55, 1.9));
    houseBoxes.push(bbox([x0, x1].flatMap((x) => [y0, y1].flatMap((y) => [0, 1.4].map((z): P3 => [x, y, z])))));
  });

  layout.trees.forEach(([x, y]) => {
    const [a, b] = P(x, y, 0);
    const [c, d] = P(x, y, 0.55);
    objects.push({
      box: { x0: x, y0: y, x1: x, y1: y },
      node: (
        <g key={`tree-${x}-${y}`}>
          <ellipse cx={a} cy={b} rx={10} ry={5} fill="#000" fillOpacity={0.05} />
          <line x1={a} y1={b} x2={c} y2={d} stroke="#B4B4BB" strokeWidth={2} />
          <circle cx={c} cy={d - 6} r={15} fill="#D3DDD4" />
          <circle cx={c - 3} cy={d - 11} r={8} fill="#E5ECE6" />
        </g>
      ),
    });
  });

  // ---- Datenleitungen und Marker ----
  const links: ReactNode[] = [];
  const personIndex = residents.findIndex((resident) => resident.id === selectedPersonId);
  if (personIndex >= 0) {
    const [hx, hy] = houseTops[personIndex]!;
    const personStopped = Boolean(residents[personIndex]!.stop);
    sources.forEach((source, i) => {
      const level = access.get(source.id) ?? "none";
      if (level === "none") return;
      // Not-Aus (global, Quelle oder Person): Die Leitung bleibt sichtbar, aber grau.
      const stopped = props.globalStop || personStopped || Boolean(source.stop);
      const [ox, oy] = officeTops[i]!;
      const cx = (hx + ox) / 2;
      const cy = Math.min(hy, oy) - 110;
      links.push(
        <path
          key={`link-${source.id}`}
          d={`M${hx.toFixed(1)},${hy.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${ox.toFixed(1)},${oy.toFixed(1)}`}
          fill="none"
          stroke={stopped ? "#C4C4CA" : AC}
          strokeWidth={2.8}
          strokeLinecap="round"
          strokeDasharray={level === "write" ? "none" : "7 6"}
        />,
      );
    });
  }

  const marks: ReactNode[] = [];
  sources.forEach((source, i) => {
    const fp = layout.offices[i]!;
    const [bx, by] = P((fp.x0 + fp.x1) / 2, (fp.y0 + fp.y1) / 2, heights[i]! + 0.15);
    const [ox, oy] = officeTops[i]!;
    const selected = source.id === selectedSourceId;
    const health = source.health;
    const filled = health === "yellow" || health === "red";
    marks.push(
      <g key={`mark-${source.id}`}>
        <line x1={bx} y1={by} x2={ox} y2={oy} stroke="#B4B4BB" strokeWidth={0.8} strokeDasharray="3 3" />
        <circle
          cx={ox}
          cy={oy}
          r={8}
          fill={filled ? HEALTH_COLORS[health] : "#FFFFFF"}
          stroke={selected ? AC : filled ? "#FFFFFF" : "#A1A1AA"}
          strokeWidth={selected ? 3 : filled ? 3 : 1.5}
        />
        {health === "green" && <circle cx={ox} cy={oy} r={3.5} fill={HEALTH_COLORS.green} />}
      </g>,
    );
  });
  if (showPlaceholder) {
    const [ox, oy] = officeTops[sources.length]!;
    marks.push(<circle key="mark-placeholder" cx={ox} cy={oy} r={8} fill="#FFFFFF" stroke="#C9C9CF" strokeWidth={1.5} strokeDasharray="3 2" />);
  }

  const connectionsOf = (resident: Resident) =>
    resident.mcps.filter((mcp) => mcp.status === "active").reduce((sum, mcp) => sum + mcp.connectionList.length, 0);

  return (
    <div className="dt-city" ref={box}>
      <div className="dt-city-layer" style={{ position: "absolute", left: offsetX, top: offsetY, transform: `scale(${scale})`, transformOrigin: "0 0" }}>
        <svg aria-hidden="true" width={frame.width} height={frame.height} viewBox={`0 0 ${frame.width} ${frame.height}`}>
          {ground}
          {paintOrder(objects.map((object) => object.box)).map((i) => objects[i]!.node)}
          {links}
          {marks}
        </svg>
      </div>

      {/* Klickflächen auf den Gebäuden; per Tastatur erreicht man dieselben Ziele über die Chips. */}
      {officeEntries.map(({ source }, i) => {
        const b = officeBoxes[i]!;
        const [left, topPx] = screen([b.left, b.top]);
        return (
          <button
            key={`hit-${source?.id ?? "placeholder"}`}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="dt-hit"
            style={{ left, top: topPx, width: b.width * scale, height: b.height * scale }}
            onClick={() => (source ? props.onPickSource(source.id) : props.onAddSource())}
          />
        );
      })}
      {residents.map((resident, i) => {
        const b = houseBoxes[i]!;
        const [left, topPx] = screen([b.left, b.top]);
        return (
          <button
            key={`hit-${resident.id}`}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="dt-hit"
            style={{ left, top: topPx, width: b.width * scale, height: b.height * scale }}
            onClick={() => props.onPickPerson(resident.id)}
          />
        );
      })}

      {sources.map((source, i) => {
        const [x, y] = screen(officeTops[i]!);
        const selected = source.id === selectedSourceId;
        const dim = personSelected && !selected && access.get(source.id) === "none";
        const unclassified = source.unclassifiedCount ?? 0;
        return (
          <button
            key={`chip-${source.id}`}
            type="button"
            className={`dt-chip${selected ? " on" : ""}`}
            style={{ left: x, top: y - 14 * Math.max(scale, 0.6), opacity: dim ? 0.45 : 1, transform: chipTransform }}
            aria-pressed={selected}
            aria-label={`Quelle ${source.name}${source.stop ? ", gestoppt" : ""}${unclassified ? `, ${unclassified} neu` : ""}`}
            onClick={() => props.onPickSource(source.id)}
          >
            {sourceIcon(source.kind, 13)}
            {source.name}
            {source.stop && <span className="dt-chip-badge stop">gestoppt</span>}
            {unclassified > 0 && <span className="dt-chip-badge">{unclassified} neu</span>}
          </button>
        );
      })}
      {showPlaceholder &&
        (() => {
          const [x, y] = screen(officeTops[sources.length]!);
          return (
            <button
              type="button"
              className={`dt-chip placeholder${props.addingSource ? " on" : ""}`}
              style={{ left: x, top: y - 14 * Math.max(scale, 0.6), transform: chipTransform }}
              aria-pressed={props.addingSource}
              onClick={props.onAddSource}
            >
              <IconPlus size={13} stroke={2} />
              Quelle anbinden
            </button>
          );
        })()}
      {residents.map((resident, i) => {
        const [x, y] = screen(houseTops[i]!);
        const selected = resident.id === selectedPersonId;
        const connections = connectionsOf(resident);
        const pending = resident.mcps.some((mcp) => mcp.status === "pending");
        const autoLocked = resident.mcps.some((mcp) => mcp.autoDisabled);
        return (
          <button
            key={`chip-${resident.id}`}
            type="button"
            className={`dt-chip house${selected ? " on" : ""}`}
            style={{ left: x, top: y - 30 * Math.max(scale, 0.6), transform: chipTransform }}
            aria-pressed={selected}
            aria-label={`${resident.name}${connections ? `, ${connections} Verbindungen` : ""}${pending ? ", MCP wartet auf Freigabe" : ""}${autoLocked ? ", MCP durch Regel gesperrt" : ""}`}
            onClick={() => props.onPickPerson(resident.id)}
          >
            <span className="dt-chip-avatar" aria-hidden="true">
              {resident.initials}
            </span>
            {resident.name}
            {resident.stop && <span className="dt-chip-badge stop">gestoppt</span>}
            {!resident.stop && autoLocked && (
              <span className="dt-chip-badge stop" title="Ein MCP wurde durch eine Alarmregel gesperrt">
                gesperrt
              </span>
            )}
            {connections > 0 && <span className="dt-chip-count">{connections}</span>}
            {pending && <span className="dt-pending-dot" title="MCP wartet auf Freigabe" />}
          </button>
        );
      })}
    </div>
  );
}
