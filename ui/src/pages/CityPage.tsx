import { Alert, Button, Center, Loader } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBuildingCommunity, IconList, IconPlus } from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import type { AccessMode } from "../../../src/shared/access";
import { ACCESS_LABELS, accessModeOf, api, ApiError, formatRelative, grantLevel, personGrants, type ActionLevel, type AreaLevel, type CitySource, type Grant, type Mcp, type Me } from "../api";
import { AddSourcePopup, SourcePickerModal, type SourceType } from "../city/AddSourcePopup";
import { CityMap, HEALTH_COLORS, sourceIcon, type Access } from "../city/CityMap";
import type { McpEditorValue } from "../city/McpEditor";
import { AccessBar, effectiveState, type ToggleState } from "../city/parts";
import { PersonPopup } from "../city/PersonPopup";
import { SourcePopup } from "../city/SourcePopup";
import { navigate, useLocation } from "../router";
import { PageHeader, useCity } from "../shell";

/**
 * Der Stadtplan: Bürogebäude sind Quellen, Häuser sind Personen.
 * Auswahl steht in der Adresse (?quelle=…&person=…), damit Seitenleiste und Bewohner-Liste hierher verlinken können.
 */
export function CityPage({ me }: { me: Me }) {
  const { city, error, reload } = useCity();
  const { path, search } = useLocation();
  const [view, setView] = useState<"city" | "list">(() => (localStorage.getItem("dt-view") === "list" ? "list" : "city"));
  const [tab, setTab] = useState<"sources" | "mcps">("sources");
  const [addType, setAddType] = useState<SourceType | null>(null);
  const [picking, setPicking] = useState(false);
  const adding = addType !== null;
  const [busy, setBusy] = useState(false);

  const fromPath = path.startsWith("/admin/quellen/") ? path.slice("/admin/quellen/".length) : null;
  const sourceId = fromPath ?? search.get("quelle");
  const installHint = search.get("installieren") === "1";
  const isEmployee = me.user.role === "mitarbeiter";
  const personId = isEmployee ? me.user.id : search.get("person");
  const failure = path === "/admin/quellen" ? search.get("fehler") : null;

  useEffect(() => {
    if (failure) {
      notifications.show({ color: "red", title: "Quelle nicht angelegt", message: failure, autoClose: false });
      navigate("/", { replace: true });
    }
  }, [failure]);

  const select = (next: { quelle?: string | null; person?: string | null }) => {
    const params = new URLSearchParams();
    const quelle = next.quelle === undefined ? sourceId : next.quelle;
    const person = next.person === undefined ? search.get("person") : next.person;
    if (quelle) params.set("quelle", quelle);
    if (person && !isEmployee) params.set("person", person);
    const query = params.toString();
    navigate(query ? `/?${query}` : "/");
  };

  const sources = useMemo(() => city?.sources ?? [], [city]);
  const source = sources.find((s) => s.id === sourceId) ?? null;
  const person = city?.residents.find((r) => r.id === personId) ?? null;

  const grants = useMemo(() => (city ? personGrants(city, personId) : new Map<string, Grant>()), [city, personId]);

  const access = useMemo(() => {
    const map = new Map<string, Access>();
    for (const s of sources) {
      let level: Access = "none";
      for (const object of s.objects) {
        const granted = grantLevel(grants.get(object.id));
        if (effectiveState(object, granted, "draft") === "on") level = "write";
        else if (effectiveState(object, granted, "read") === "on" && level === "none") level = "read";
      }
      map.set(s.id, level);
    }
    return map;
  }, [sources, grants]);

  if (error && !city) {
    return (
      <>
        <PageHeader title="Stadtplan" />
        <div className="dt-page">
          <Alert color="red">{error}</Alert>
        </div>
      </>
    );
  }
  if (!city) {
    return (
      <Center h="100%">
        <Loader />
      </Center>
    );
  }

  const full = me.user.role !== "mitarbeiter";

  /** Führt eine Änderung aus, zeigt Erfolg oder Fehler und lädt die Stadt neu. Liefert, ob es geklappt hat. */
  const run = async (action: () => Promise<unknown>, success?: string): Promise<boolean> => {
    setBusy(true);
    try {
      await action();
      if (success) notifications.show({ message: success, color: "brand" });
      return true;
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
      return false;
    } finally {
      await reload();
      setBusy(false);
    }
  };

  const setGrant = (objectId: string, level: ActionLevel | null | "inherit") =>
    run(() => api.put("/api/admin/grants", { userId: personId, objectId, level: level ?? "none" }));

  const setMode = async (id: string, mode: AccessMode) => {
    const done = await run(() => api.put("/api/admin/source-access", { userId: personId, sourceId: id, mode }));
    // Zum Anpassen gleich die Bereiche zeigen.
    if (done && mode === "custom" && id !== sourceId) select({ quelle: id });
  };

  const sourceActions = (s: CitySource) => ({
    onSetArea: (objectId: string, level: AreaLevel | "inherit", disabledActions?: string[]) =>
      run(() => api.put(`/api/admin/areas/${objectId}`, { level, ...(disabledActions ? { disabledActions } : {}) })),
    onSync: () => run(() => api.post(`/api/admin/sources/${s.id}/sync`), "Synchronisiert."),
    onRename: (name: string) => run(() => api.patch(`/api/admin/sources/${s.id}`, { name })),
    onResponsible: (userId: string | null) => run(() => api.put(`/api/admin/sources/${s.id}/responsible`, { userId })),
    onDelete: () =>
      run(async () => {
        await api.delete(`/api/admin/sources/${s.id}`);
        select({ quelle: null });
      }, "Quelle entfernt."),
    onSetAccess: (level: ActionLevel) =>
      run(async () => {
        const result = await api.put<{ pending: boolean }>(`/api/admin/sources/${s.id}/access`, { level });
        notifications.show({
          color: "brand",
          message: result.pending
            ? "⚡ Ausführen wartet auf die Freigabe durch eine zweite Person."
            : `Global: ${ACCESS_LABELS[level]}.${level !== "read" && s.kind === "github" ? " Die App braucht bei GitHub die passenden Rechte." : ""}`,
        });
      }),
    onApproveAccess: () => run(() => api.post(`/api/admin/sources/${s.id}/access/approve`), "⚡ Ausführen freigegeben."),
    onDiscardAccess: () => run(() => api.post(`/api/admin/sources/${s.id}/access/discard`), "Anfrage verworfen."),
    onStop: (reason: string) => run(() => api.post("/api/admin/emergency", { scope: "source", sourceId: s.id, reason: reason || undefined }), "Quelle gestoppt."),
    onEndStop: (stopId: string, reason: string) => run(() => api.post(`/api/admin/emergency/${stopId}/end`, { reason }), "Not-Aus aufgehoben."),
    onAccount: (method: "put" | "post" | "delete", path: string, body: unknown, success: string) =>
      run(() => {
        const url = `/api/admin/sources/${s.id}/accounts${path}`;
        return method === "delete" ? api.delete(url) : method === "put" ? api.put(url, body) : api.post(url, body);
      }, success),
  });

  const scopeBody = (value: McpEditorValue) => ({
    template: value.scope.template,
    customActions: value.scope.customActions,
    sourceIds: value.scope.sourceIds,
    objectLevels: value.scope.objectLevels,
  });

  const mcpActions = {
    onCreateMcp: (value: McpEditorValue) =>
      run(async () => {
        const { mcp } = await api.post<{ mcp: Mcp }>("/api/admin/mcps", { userId: personId, name: value.name, ...scopeBody(value) });
        notifications.show({
          color: "brand",
          message: mcp.status === "pending" ? "MCP angelegt. Er wartet auf die Freigabe durch eine zweite Person." : "MCP angelegt.",
        });
      }),
    onUpdateMcp: (mcp: Mcp, value: McpEditorValue) =>
      run(async () => {
        const scope = scopeBody(value);
        const scopeChanged =
          scope.template !== mcp.template ||
          JSON.stringify([...scope.customActions].sort()) !== JSON.stringify([...mcp.customActions].sort()) ||
          JSON.stringify(scope.sourceIds && [...scope.sourceIds].sort()) !== JSON.stringify(mcp.sourceIds && [...mcp.sourceIds].sort()) ||
          JSON.stringify(Object.entries(scope.objectLevels).sort()) !== JSON.stringify(Object.entries(mcp.objectLevels).sort());
        const rulesChanged =
          value.rules.maxRecords !== mcp.maxRecords ||
          value.rules.maxWritesPerHour !== mcp.maxWritesPerHour ||
          JSON.stringify(value.rules.workingHours) !== JSON.stringify(mcp.workingHours) ||
          JSON.stringify(value.rules.allowedNetworks) !== JSON.stringify(mcp.allowedNetworks);
        const alarmsChanged = JSON.stringify(value.alarms) !== JSON.stringify(mcp.alarmOverrides);
        if (!scopeChanged && !rulesChanged && !alarmsChanged) return;
        const { mcp: updated } = await api.patch<{ mcp: Mcp }>(`/api/admin/mcps/${mcp.id}`, {
          ...(scopeChanged ? scope : {}),
          ...(rulesChanged ? { rules: value.rules } : {}),
          ...(alarmsChanged ? { alarmOverrides: value.alarms } : {}),
        });
        notifications.show({
          color: "brand",
          message: updated.pendingChange ? "Gespeichert. Die Erweiterung wartet auf die Freigabe durch eine zweite Person." : "Gespeichert. Gilt ab dem nächsten Aufruf.",
        });
      }),
    onDiscardChange: (mcp: Mcp) => run(() => api.post(`/api/admin/mcps/${mcp.id}/discard-change`), "Erweiterung verworfen."),
    onApprove: (mcp: Mcp) => run(() => api.post(`/api/admin/mcps/${mcp.id}/approve`), "MCP freigegeben."),
    onSetStatus: (mcp: Mcp, status: "active" | "disabled", reason?: string) => run(() => api.patch(`/api/admin/mcps/${mcp.id}`, { status, ...(reason ? { reason } : {}) })),
    onDeleteMcp: (mcp: Mcp) => {
      if (window.confirm(`MCP „${mcp.name}“ löschen? Alle Verbindungen werden getrennt.`)) void run(() => api.delete(`/api/admin/mcps/${mcp.id}`), "MCP gelöscht.");
    },
    onRevoke: (connectionId: string, own: boolean) =>
      run(() => api.post(own ? `/api/my/connections/${connectionId}/revoke` : `/api/admin/connections/${connectionId}/revoke`), "Verbindung getrennt."),
    onStop: (reason: string, revokeConnections: boolean) =>
      run(() => api.post("/api/admin/emergency", { scope: "user", userId: personId, reason: reason || undefined, revokeConnections }), "Alle MCPs gestoppt."),
    onEndStop: (stopId: string, reason: string) => run(() => api.post(`/api/admin/emergency/${stopId}/end`, { reason }), "Not-Aus aufgehoben."),
  };

  return (
    <>
      <PageHeader
        title={
          <>
            Stadtplan
            {person && <span className="dt-pill">{person.name}</span>}
          </>
        }
      >
        {city.canEdit && view === "list" && (
          <Button size="compact-sm" variant="default" leftSection={<IconPlus size={14} />} onClick={() => setPicking(true)}>
            Quelle anbinden
          </Button>
        )}
        <span className="dt-segmented" role="group" aria-label="Darstellung">
          {(
            [
              ["city", "Stadt", <IconBuildingCommunity key="i" size={14} />],
              ["list", "Liste", <IconList key="i" size={14} />],
            ] as const
          ).map(([value, label, icon]) => (
            <button
              key={value}
              type="button"
              aria-pressed={view === value}
              onClick={() => {
                setView(value);
                localStorage.setItem("dt-view", value);
              }}
            >
              {icon}
              {label}
            </button>
          ))}
        </span>
      </PageHeader>

      {view === "city" ? (
        <CityMap
          sources={sources}
          residents={city.residents}
          selectedSourceId={adding ? null : sourceId}
          selectedPersonId={personId}
          access={access}
          globalStop={city.emergency.global !== null}
          onPickSource={(id) => {
            setAddType(null);
            select({ quelle: id === sourceId ? null : id });
          }}
          onPickPerson={(id) => !isEmployee && select({ person: id === personId ? null : id })}
        />
      ) : (
        <SourceList narrow={source !== null || adding} sources={sources} selectedId={sourceId} access={personId ? access : null} grants={grants} full={full} onPick={(id) => select({ quelle: id === sourceId ? null : id })} />
      )}

      {city.canEdit && view === "city" && (
        <Button className="dt-add-source" size="sm" variant="default" leftSection={<IconPlus size={15} />} onClick={() => setPicking(true)}>
          Quelle anbinden
        </Button>
      )}

      {!source && !person && !adding && view === "city" && sources.length === 0 && city.canEdit && (
        <div className="dt-hint">Noch keine Quelle angebunden. Klicken Sie unten rechts auf „Quelle anbinden“.</div>
      )}

      <SourcePickerModal
        opened={picking}
        onClose={() => setPicking(false)}
        onPick={(type) => {
          setPicking(false);
          setAddType(type);
          select({ quelle: null });
        }}
      />
      {addType && (
        <AddSourcePopup
          key={addType}
          type={addType}
          onBack={() => setPicking(true)}
          onClose={() => setAddType(null)}
          onCreated={(id) => {
            setAddType(null);
            void reload().then(() => navigate(`/?quelle=${id}&installieren=1`));
          }}
        />
      )}
      {source && !adding && (
        <SourcePopup
          source={source}
          person={person}
          mode={person ? accessModeOf(city, person.id, source.id) : null}
          grants={grants}
          canEdit={city.canEdit}
          full={full}
          installHint={installHint}
          viewer={city.viewer}
          busy={busy}
          onClose={() => select({ quelle: null })}
          residents={city.residents}
          onSetGrant={setGrant}
          {...sourceActions(source)}
        />
      )}
      {person && (
        <PersonPopup
          person={person}
          sources={sources}
          grants={grants}
          access={access}
          selectedSourceId={sourceId}
          viewer={city.viewer}
          city={city}
          tab={tab}
          busy={busy}
          beside={(source !== null || adding) && view === "city"}
          onTab={setTab}
          onClose={() => (isEmployee ? undefined : select({ person: null }))}
          onPickSource={(id) => select({ quelle: id === sourceId ? null : id })}
          onSetMode={(id, mode) => void setMode(id, mode)}
          {...mcpActions}
        />
      )}
    </>
  );
}

const HEALTH_TEXT = { green: "in Ordnung", yellow: "Hinweis", red: "Achtung", unknown: "ungeprüft" } as const;

/** Die Stadt als Tabelle: bedienbar per Tastatur, übersichtlich bei vielen Quellen. */
function SourceList({
  narrow,
  sources,
  selectedId,
  access,
  grants,
  full,
  onPick,
}: {
  narrow: boolean;
  sources: CitySource[];
  selectedId: string | null;
  access: Map<string, Access> | null;
  grants: Map<string, Grant>;
  full: boolean;
  onPick: (id: string) => void;
}) {
  return (
    <div className="dt-list" style={narrow ? { paddingRight: 380 } : undefined}>
      <table>
        <thead>
          <tr>
            <th>Quelle</th>
            <th>Zugang</th>
            {full && <th>Verbindung</th>}
            <th>Objekte</th>
            {access && <th style={{ width: 180 }}>Lesen</th>}
            {full && <th>Synchronisiert</th>}
          </tr>
        </thead>
        <tbody>
          {sources.map((source) => {
            const states: ToggleState[] = source.objects.filter((o) => !o.missing).map((o) => effectiveState(o, grantLevel(grants.get(o.id)), "read"));
            return (
              <tr
                key={source.id}
                className="clickable"
                tabIndex={0}
                aria-selected={source.id === selectedId}
                onClick={() => onPick(source.id)}
                onKeyDown={(event) => (event.key === "Enter" || event.key === " ") && (event.preventDefault(), onPick(source.id))}
              >
                <td>
                  <span style={{ display: "flex", alignItems: "center", gap: 10, fontWeight: 500 }}>
                    <span className="dt-icon-tile small" aria-hidden="true">
                      {sourceIcon(source.kind, 13)}
                    </span>
                    {source.name}
                    {source.stop && <span className="dt-chip-badge stop">gestoppt</span>}
                    {(source.unclassifiedCount ?? 0) > 0 && <span className="dt-chip-badge">{source.unclassifiedCount} neu</span>}
                  </span>
                </td>
                <td style={{ color: "var(--dt-muted)" }}>{source.connection}</td>
                {full && (
                  <td>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span
                        className="dt-dot large"
                        style={{ background: source.health === "unknown" ? "#FFFFFF" : HEALTH_COLORS[source.health], border: source.health === "unknown" ? "1.5px solid #A1A1AA" : undefined }}
                      />
                      {HEALTH_TEXT[source.health]}
                    </span>
                  </td>
                )}
                <td>{source.objects.filter((o) => !o.missing).length}</td>
                {access && (
                  <td>
                    <AccessBar states={states} />
                  </td>
                )}
                {full && <td style={{ color: "var(--dt-muted)" }}>{formatRelative(source.lastSyncAt)}</td>}
              </tr>
            );
          })}
          {sources.length === 0 && (
            <tr>
              <td colSpan={7} style={{ color: "var(--dt-muted)" }}>
                Noch keine Quellen.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
