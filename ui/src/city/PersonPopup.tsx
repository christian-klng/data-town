import { ActionIcon, Badge, Button, CopyButton, Group, Menu, Select, Text, TextInput, Tooltip } from "@mantine/core";
import { IconCheck, IconChevronRight, IconCopy, IconDots, IconPlus, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { formatRelative, type CitySource, type Grant, type Mcp, type Resident, type Role } from "../api";
import { sourceIcon, type Access } from "./CityMap";
import { AccessBar, ClassDots, type ToggleState } from "./parts";

export interface PersonPopupProps {
  person: Resident;
  sources: CitySource[];
  grants: Map<string, Grant>;
  access: Map<string, Access>;
  selectedSourceId: string | null;
  viewer: { id: string; role: Role };
  templates: Record<string, string>;
  tab: "sources" | "mcps";
  busy: boolean;
  /** Ein Quellen-Popup ist rechts offen: Platz lassen. */
  beside: boolean;
  onTab: (tab: "sources" | "mcps") => void;
  onClose: () => void;
  onPickSource: (id: string) => void;
  onCreateMcp: (name: string, template: string) => Promise<boolean>;
  onApprove: (mcp: Mcp) => void;
  onSetStatus: (mcp: Mcp, status: "active" | "disabled") => void;
  onDeleteMcp: (mcp: Mcp) => void;
  onRevoke: (connectionId: string, own: boolean) => void;
}

const STATUS = {
  active: { label: "aktiv", color: "green" },
  pending: { label: "wartet auf Freigabe", color: "orange" },
  disabled: { label: "gesperrt", color: "gray" },
} as const;

export function PersonPopup(props: PersonPopupProps) {
  const { person, sources, grants, access, viewer, tab } = props;
  const pending = person.mcps.filter((mcp) => mcp.status === "pending").length;

  return (
    <section className={`dt-popup person${props.beside ? " beside" : ""}`} aria-label={`Zugriff von ${person.name}`}>
      <div className="dt-person-head">
        <span className="dt-avatar on" aria-hidden="true">
          {person.initials}
        </span>
        <span style={{ fontSize: 15, fontWeight: 600 }}>{person.name}</span>
        <span style={{ color: "var(--dt-muted)" }}>
          {person.roleLabel}
          {!person.active && " · deaktiviert"}
        </span>
        <div className="dt-tabs" role="tablist" aria-label="Ansicht">
          <button type="button" role="tab" aria-selected={tab === "sources"} onClick={() => props.onTab("sources")}>
            Quellen
          </button>
          <button type="button" role="tab" aria-selected={tab === "mcps"} onClick={() => props.onTab("mcps")}>
            MCPs {person.mcps.length > 0 && <span style={{ color: "var(--dt-muted)", fontWeight: 400 }}>{person.mcps.length}</span>}
            {pending > 0 && <span className="dt-pending-dot" style={{ display: "inline-block", marginLeft: 6, verticalAlign: 1 }} />}
          </button>
        </div>
        {viewer.role !== "mitarbeiter" && (
          <button type="button" className="dt-close" aria-label="Schließen" onClick={props.onClose}>
            <IconX size={15} />
          </button>
        )}
      </div>
      <div className="dt-person-body">{tab === "sources" ? sourcesTab() : <McpsTab {...props} />}</div>
    </section>
  );

  function sourcesTab() {
    if (sources.length === 0) {
      return (
        <Text size="sm" c="dimmed" p="lg">
          {viewer.role === "mitarbeiter" ? "Sie haben noch keine Rechte auf Daten. Ein Admin kann sie vergeben." : "Noch keine Quellen angebunden."}
        </Text>
      );
    }
    return (
      <>
        <div className="dt-grid-row head">
          <span>Quelle</span>
          <span>Verbindung</span>
          <span>Klassen</span>
          <span>Lesen</span>
          <span>Schreiben</span>
          <span />
        </div>
        {sources.map((source) => {
          const readStates: ToggleState[] = source.objects.filter((o) => !o.missing).map((o) => (grants.get(o.id)?.read && o.canRead ? "on" : o.canRead ? "off" : "na"));
          const writeStates: ToggleState[] = source.objects.filter((o) => !o.missing).map((o) => (grants.get(o.id)?.write && o.canWrite ? "on" : o.canWrite ? "off" : "na"));
          const none = access.get(source.id) === "none";
          return (
            <button
              key={source.id}
              type="button"
              className={`dt-grid-row${none ? " off" : ""}`}
              aria-pressed={source.id === props.selectedSourceId}
              onClick={() => props.onPickSource(source.id)}
            >
              <span style={{ display: "flex", alignItems: "center", gap: 10, fontWeight: 500, minWidth: 0 }}>
                <span className="dt-icon-tile small" aria-hidden="true">
                  {sourceIcon(source.kind, 13)}
                </span>
                <span className="dt-ellipsis">{source.name}</span>
              </span>
              <span className="dt-ellipsis" style={{ color: "var(--dt-muted)" }}>
                {source.connection}
              </span>
              <ClassDots objects={source.objects} />
              <AccessBar states={readStates} />
              <AccessBar states={writeStates} />
              <IconChevronRight size={14} color="var(--dt-faint)" />
            </button>
          );
        })}
      </>
    );
  }
}

function McpsTab(props: PersonPopupProps) {
  const { person, viewer } = props;
  const isAdmin = viewer.role === "admin";
  const own = person.id === viewer.id;
  const [name, setName] = useState("");
  const [template, setTemplate] = useState(Object.keys(props.templates)[0] ?? "read_only");
  const [creating, setCreating] = useState(false);

  return (
    <div>
      {person.mcps.length === 0 && !creating && (
        <Text size="sm" c="dimmed" px={20} py="md">
          {own ? "Für Sie ist noch kein MCP eingerichtet." : "Noch kein MCP eingerichtet."} Ein MCP ist der Zugang, über den ein KI-Werkzeug wie Claude oder ChatGPT
          die freigegebenen Daten lesen darf.
        </Text>
      )}
      {person.mcps.map((mcp) => (
        <div key={mcp.id} className="dt-mcp">
          <Group gap="sm" wrap="nowrap">
            <span style={{ fontWeight: 600 }}>{mcp.name}</span>
            <Badge variant="light" color="gray" size="sm">
              {mcp.templateLabel}
            </Badge>
            <Badge variant="light" color={STATUS[mcp.status].color} size="sm">
              {STATUS[mcp.status].label}
            </Badge>
            {mcp.status === "active" && mcp.approvedWithoutSecondPerson && (
              <Tooltip label="Es gab keine zweite Person, die hätte freigeben können." withArrow>
                <Badge variant="outline" color="orange" size="sm">
                  ohne zweite Person
                </Badge>
              </Tooltip>
            )}
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              {mcp.status === "pending" && (viewer.role === "admin" || viewer.role === "pruefer") && !own && (
                <Button size="compact-sm" onClick={() => props.onApprove(mcp)} loading={props.busy}>
                  Freigeben
                </Button>
              )}
              {isAdmin && (
                <Menu position="bottom-end" shadow="xl">
                  <Menu.Target>
                    <ActionIcon variant="subtle" color="gray" aria-label={`Aktionen für ${mcp.name}`}>
                      <IconDots size={15} />
                    </ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    {mcp.status === "disabled" ? (
                      <Menu.Item onClick={() => props.onSetStatus(mcp, "active")}>Wieder aktivieren</Menu.Item>
                    ) : (
                      <Menu.Item onClick={() => props.onSetStatus(mcp, "disabled")}>Sperren (trennt alle Verbindungen)</Menu.Item>
                    )}
                    <Menu.Item color="red" onClick={() => props.onDeleteMcp(mcp)}>
                      Löschen
                    </Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              )}
            </span>
          </Group>
          {mcp.status === "active" && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ color: "var(--dt-muted)", width: 96, flexShrink: 0 }}>Adresse</span>
              <div className="dt-url" style={{ flex: 1 }}>
                <span>{mcp.url}</span>
                <CopyButton value={mcp.url}>
                  {({ copied, copy }) => (
                    <Button size="compact-xs" variant={copied ? "light" : "subtle"} onClick={copy} leftSection={copied ? <IconCheck size={12} /> : <IconCopy size={12} />}>
                      {copied ? "Kopiert" : "Kopieren"}
                    </Button>
                  )}
                </CopyButton>
              </div>
            </div>
          )}
          {mcp.status === "pending" && (
            <Text size="sm" c="dimmed">
              {own
                ? "Eine zweite Person (ein anderer Admin) muss diesen MCP freigeben, bevor er sich verbinden lässt."
                : "Wartet auf die Freigabe durch eine zweite Person."}
            </Text>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <span style={{ color: "var(--dt-muted)", width: 96, flexShrink: 0 }}>Verbindungen</span>
            <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1 }}>
              {mcp.connectionList.length === 0 && <span style={{ color: "var(--dt-muted)" }}>keine</span>}
              {mcp.connectionList.map((connection) => (
                <div key={connection.id} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontWeight: 500 }}>{connection.clientName ?? "Unbekanntes Werkzeug"}</span>
                  <span style={{ color: "var(--dt-muted)" }}>zuletzt {formatRelative(connection.lastUsedAt ?? connection.createdAt)}</span>
                  {(isAdmin || own) && (
                    <Button size="compact-xs" variant="subtle" color="red" ml="auto" onClick={() => props.onRevoke(connection.id, own)}>
                      Trennen
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      ))}
      {isAdmin &&
        (creating ? (
          <form
            className="dt-mcp"
            style={{ flexDirection: "row", alignItems: "flex-end" }}
            onSubmit={async (event) => {
              event.preventDefault();
              if (await props.onCreateMcp(name, template)) {
                setName("");
                setCreating(false);
              }
            }}
          >
            <TextInput label="Name" placeholder="z.B. Claude Desktop" value={name} onChange={(event) => setName(event.currentTarget.value)} required autoFocus style={{ flex: 1 }} />
            <Select
              label="Vorlage"
              data={Object.entries(props.templates).map(([value, label]) => ({ value, label }))}
              value={template}
              onChange={(value) => value && setTemplate(value)}
              allowDeselect={false}
              w={160}
            />
            <Button type="submit" loading={props.busy}>
              Anlegen
            </Button>
            <Button variant="default" onClick={() => setCreating(false)}>
              Abbrechen
            </Button>
          </form>
        ) : (
          <div style={{ padding: "10px 14px" }}>
            <Button variant="subtle" size="compact-sm" leftSection={<IconPlus size={14} />} onClick={() => setCreating(true)} disabled={!person.active}>
              MCP anlegen
            </Button>
          </div>
        ))}
    </div>
  );
}
