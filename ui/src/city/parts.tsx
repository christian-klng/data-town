import { Menu, Tooltip } from "@mantine/core";
import { IconEye, IconPencil } from "@tabler/icons-react";
import { CLASSIFICATION_HINTS, CLASSIFICATION_LABELS, CLASSIFICATIONS, type Classification, type CityObject } from "../api";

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

/** Punkte der Stufen, die in einer Quelle vorkommen, in fester Reihenfolge. */
export function ClassDots({ objects, large }: { objects: CityObject[]; large?: boolean }) {
  const present = CLASSIFICATIONS.filter((value) => objects.some((object) => !object.missing && object.classification === value));
  if (present.length === 0) return <span style={{ color: "var(--dt-faint)" }}>–</span>;
  return (
    <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
      {present.map((value) => (
        <Tooltip key={value} label={CLASSIFICATION_LABELS[value]} withArrow openDelay={300}>
          <span style={{ display: "inline-flex" }}>
            <ClassDot value={value} large={large} />
          </span>
        </Tooltip>
      ))}
    </span>
  );
}

/** Einstufungspunkt, den ein Admin anklicken kann, um die Stufe zu ändern. */
export function ClassPicker({
  value,
  editable,
  onChange,
}: {
  value: Classification;
  editable: boolean;
  onChange: (value: Classification) => void;
}) {
  const label = `Einstufung: ${CLASSIFICATION_LABELS[value]}`;
  if (!editable) {
    return (
      <Tooltip label={label} withArrow openDelay={300}>
        <span className="dt-dot-button" aria-label={label} role="img">
          <ClassDot value={value} large />
        </span>
      </Tooltip>
    );
  }
  return (
    <Menu position="bottom-start" shadow="xl" width={250}>
      <Menu.Target>
        <button type="button" className="dt-dot-button" aria-label={`${label}. Ändern`}>
          <ClassDot value={value} large />
        </button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Einstufen als</Menu.Label>
        {CLASSIFICATIONS.map((option) => (
          <Menu.Item
            key={option}
            leftSection={<ClassDot value={option} large />}
            onClick={() => option !== value && onChange(option)}
            style={option === value ? { background: "var(--dt-accent-soft)" } : undefined}
          >
            <span style={{ fontWeight: 500 }}>{CLASSIFICATION_LABELS[option]}</span>
            <span style={{ color: "var(--dt-muted)", fontSize: 12 }}> · {CLASSIFICATION_HINTS[option]}</span>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

export type ToggleState = "on" | "off" | "na";

/** Schalter 👁 Lesen oder ✏️ Schreiben. „na“: lässt sich für dieses Objekt nicht vergeben (gestrichelt). */
export function RightToggle({
  kind,
  objectName,
  state,
  disabled,
  reason,
  onToggle,
}: {
  kind: "read" | "write";
  objectName: string;
  state: ToggleState;
  disabled: boolean;
  reason?: string;
  onToggle: () => void;
}) {
  const label = kind === "read" ? "Lesen" : "Schreiben";
  const title = state === "na" ? `${label}: ${reason ?? "nicht möglich"}` : `${label}: ${state === "on" ? "erlaubt" : "nicht erlaubt"}`;
  return (
    <Tooltip label={title} withArrow openDelay={300}>
      <button
        type="button"
        className={`dt-toggle${state === "na" ? " na" : ""}`}
        aria-label={`${objectName} · ${title}`}
        aria-pressed={state === "on"}
        disabled={disabled || state === "na"}
        onClick={onToggle}
      >
        {kind === "read" ? <IconEye size={14} stroke={1.8} /> : <IconPencil size={14} stroke={1.8} />}
      </button>
    </Tooltip>
  );
}

/** Warum sich ein Objekt nicht vergeben lässt. */
export function unavailableReason(object: CityObject, kind: "read" | "write"): string {
  if (object.missing) return "in der Quelle verschwunden";
  if (object.classification === "unclassified") return "erst einstufen";
  if (object.classification === "blocked") return "gesperrt, für die KI unsichtbar";
  if (kind === "write") return "für diese Quelle noch nicht verfügbar";
  return "nicht möglich";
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
