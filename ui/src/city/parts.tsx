import { Menu, Tooltip } from "@mantine/core";
import { IconArrowBackUp, IconBolt, IconCheck, IconEye, IconInfoCircle, IconPencil } from "@tabler/icons-react";
import { CLASSIFICATION_HINTS, CLASSIFICATION_LABELS, CLASSIFICATIONS, type ActionLevel, type Classification, type CityObject } from "../api";

/** Kleine Bausteine der Stadt-Oberfläche: Einstufungspunkte, Rechte-Schalter, Anteilsbalken. */

export const CLASS_COLORS: Record<Classification, string> = {
  unclassified: "#FFFFFF",
  public: "#4CB782",
  internal: "#A1A1AA",
  personal: "#E2B93B",
  blocked: "#EB5757",
};

export function ClassDot({ value, large }: { value: Classification; large?: boolean }) {
  return (
    <span
      className={`dt-dot${large ? " large" : ""}`}
      style={{
        background: CLASS_COLORS[value],
        border: value === "unclassified" ? "1.5px solid #A1A1AA" : undefined,
      }}
    />
  );
}

/**
 * Einstufungspunkt, den ein Admin anklicken kann, um die Stufe zu ändern.
 * Unterobjekte (Ordner) können zurück auf „geerbt“; eine geerbte Stufe zeigt der Punkt mit gestricheltem Ring.
 */
export function ClassPicker({
  value,
  editable,
  inheritable = false,
  inherited = false,
  onChange,
}: {
  value: Classification;
  editable: boolean;
  /** Hat ein Elternobjekt: „Vom Ordner darüber erben“ anbieten. */
  inheritable?: boolean;
  inherited?: boolean;
  onChange: (value: Classification | "inherit") => void;
}) {
  const label = `Einstufung: ${CLASSIFICATION_LABELS[value]}${inherited ? " (geerbt)" : ""}`;
  const dot = (
    <span className={inherited ? "dt-dot-inherited" : undefined} style={{ display: "inline-flex" }}>
      <ClassDot value={value} large />
    </span>
  );
  if (!editable) {
    return (
      <Tooltip label={label} withArrow openDelay={300}>
        <span className="dt-dot-button" aria-label={label} role="img">
          {dot}
        </span>
      </Tooltip>
    );
  }
  return (
    <Menu position="bottom-start" shadow="xl" width={250}>
      <Menu.Target>
        <button type="button" className="dt-dot-button" aria-label={`${label}. Ändern`}>
          {dot}
        </button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Einstufen als</Menu.Label>
        {CLASSIFICATIONS.map((option) => (
          <Menu.Item
            key={option}
            leftSection={<ClassDot value={option} large />}
            onClick={() => (option !== value || inherited) && onChange(option)}
            style={option === value && !inherited ? { background: "var(--dt-accent-soft)" } : undefined}
          >
            <span style={{ fontWeight: 500 }}>{CLASSIFICATION_LABELS[option]}</span>
            <span style={{ color: "var(--dt-muted)", fontSize: 12 }}> · {CLASSIFICATION_HINTS[option]}</span>
          </Menu.Item>
        ))}
        {inheritable && (
          <>
            <Menu.Divider />
            <Menu.Item
              leftSection={<IconArrowBackUp size={15} stroke={1.8} />}
              onClick={() => !inherited && onChange("inherit")}
              style={inherited ? { background: "var(--dt-accent-soft)" } : undefined}
            >
              <span style={{ fontWeight: 500 }}>Geerbt</span>
              <span style={{ color: "var(--dt-muted)", fontSize: 12 }}> · wie der Ordner darüber</span>
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

export type ToggleState = "on" | "off" | "na";

const TOGGLE_LABELS: Record<ActionLevel, string> = { read: "Lesen", draft: "Schreiben", execute: "Ausführen" };

export function LevelIcon({ level, size = 14 }: { level: ActionLevel; size?: number }) {
  if (level === "read") return <IconEye size={size} stroke={1.8} />;
  if (level === "draft") return <IconPencil size={size} stroke={1.8} />;
  return <IconBolt size={size} stroke={1.8} />;
}

/**
 * Schalter 👁 Lesen, ✏️ Schreiben oder ⚡ Ausführen (KONZEPT.md, Abschnitt 14):
 * „na“ = nicht möglich (gestrichelt, Grund im Tooltip), „off“ = grauer Rahmen, „on“ = in der Akzentfarbe gefüllt mit Haken.
 */
export function RightToggle({
  level,
  objectName,
  state,
  disabled,
  reason,
  inherited = false,
  onToggle,
}: {
  level: ActionLevel;
  objectName: string;
  state: ToggleState;
  disabled: boolean;
  reason?: string | null;
  /** Recht kommt vom Ordner darüber (heller dargestellt). */
  inherited?: boolean;
  onToggle: () => void;
}) {
  const label = TOGGLE_LABELS[level];
  const title =
    state === "na" ? `${label}: ${reason ?? "nicht möglich"}` : `${label}: ${state === "on" ? (inherited ? "erlaubt (geerbt)" : "erlaubt") : "nicht erlaubt"}`;
  return (
    <Tooltip label={title} withArrow openDelay={300}>
      <button
        type="button"
        className={`dt-toggle${state === "na" ? " na" : ""}${inherited ? " inherited" : ""}`}
        aria-label={`${objectName} · ${title}`}
        aria-pressed={state === "on"}
        disabled={disabled || state === "na"}
        onClick={onToggle}
      >
        {state === "on" ? <IconCheck size={14} stroke={2.4} /> : <LevelIcon level={level} />}
      </button>
    </Tooltip>
  );
}

/** Beschriftung mit Info-Symbol: Die Erklärung steht im Tooltip (Überfahren, Tastatur, Antippen) statt unter dem Feld. */
export function InfoLabel({ children, info }: { children: React.ReactNode; info: string }) {
  return (
    <span className="dt-info-label">
      {children}
      <Tooltip label={info} withArrow multiline w={280} events={{ hover: true, focus: true, touch: true }}>
        <button type="button" className="dt-info" aria-label="Erklärung">
          <IconInfoCircle size={14} />
        </button>
      </Tooltip>
    </span>
  );
}

/** Kopfzeile über den Schaltern. */
/**
 * Kopf über den Schaltern 👁 ✏️ ⚡. Gleicher Aufbau wie eine Zeile (Platz für den Zurück-Pfeil, Abstand 4 px,
 * je 28 px), damit die Symbole genau über den Schaltern stehen. `trailing`: Zeilen haben rechts noch den Pfeil zum
 * Aufklappen.
 */
export function ToggleHeads({ trailing = false }: { trailing?: boolean }) {
  return (
    <span className="dt-toggles" style={{ gap: 4 }} aria-hidden="true">
      <span style={{ width: 20 }} />
      {(["read", "draft", "execute"] as const).map((level) => (
        <Tooltip key={level} label={TOGGLE_LABELS[level]} withArrow openDelay={300}>
          <span style={{ width: 28, display: "inline-flex", justifyContent: "center" }}>
            <LevelIcon level={level} size={13} />
          </span>
        </Tooltip>
      ))}
      {trailing && <span style={{ width: 20 }} />}
    </span>
  );
}

/**
 * Zustand der drei Schalter für ein Objekt. Ein vergebenes Recht bleibt sichtbar (und lässt sich ausschalten),
 * auch wenn es gerade nicht wirkt.
 */
export function toggleStates(object: CityObject, level: ActionLevel | null): Record<ActionLevel, ToggleState> {
  const rank = level ? LEVEL_RANK[level] : 0;
  const state = (target: ActionLevel, possible: boolean): ToggleState =>
    rank >= LEVEL_RANK[target] ? "on" : possible ? "off" : "na";
  return { read: state("read", object.canRead), draft: state("draft", object.canWrite), execute: state("execute", object.canExecute) };
}

/** Für Übersichten: „an“ nur, wenn das Recht vergeben ist und auch wirkt. */
export function effectiveState(object: CityObject, level: ActionLevel | null, target: ActionLevel): ToggleState {
  const possible = target === "read" ? object.canRead : target === "draft" ? object.canWrite : object.canExecute;
  if (!possible) return "na";
  return level && LEVEL_RANK[level] >= LEVEL_RANK[target] ? "on" : "off";
}

/** Neue Stufe nach einem Klick: Einschalten schaltet die niedrigeren mit ein, Ausschalten die höheren mit aus. */
export function nextLevel(current: ActionLevel | null, clicked: ActionLevel): ActionLevel | null {
  const on = current !== null && LEVEL_RANK[current] >= LEVEL_RANK[clicked];
  if (!on) return clicked;
  if (clicked === "read") return null;
  return clicked === "draft" ? "read" : "draft";
}

export const LEVEL_RANK: Record<ActionLevel, number> = { read: 1, draft: 2, execute: 3 };

export function reasonFor(object: CityObject, level: ActionLevel): string | null {
  return level === "read" ? object.readReason : level === "draft" ? object.writeReason : object.executeReason;
}

/** Segmente für bis zu 12 Objekte, darüber ein Anteilsbalken („4 von 80“). */
export function AccessBar({ states }: { states: ToggleState[] }) {
  if (states.length === 0) return <span style={{ color: "var(--dt-faint)" }}>–</span>;
  if (states.every((state) => state === "na")) {
    return (
      <span className="dt-segments" aria-label="nicht verfügbar" title="nicht verfügbar">
        <span className="na" />
      </span>
    );
  }
  if (states.length < 12) {
    return (
      <span className="dt-segments" aria-label={`${states.filter((s) => s === "on").length} von ${states.length}`}>
        {states.map((state, i) => (
          <span key={i} className={state === "off" ? "" : state} />
        ))}
      </span>
    );
  }
  const on = states.filter((state) => state === "on").length;
  return (
    <span className="dt-ratio">
      <span className="dt-ratio-bar">
        <span style={{ width: `${(on / states.length) * 100}%` }} />
      </span>
      <span style={{ fontSize: 12, color: "var(--dt-muted)", whiteSpace: "nowrap" }}>
        {on} von {states.length}
      </span>
    </span>
  );
}
