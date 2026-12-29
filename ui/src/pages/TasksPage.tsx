import { Alert, Anchor, Badge, Button, Card, Center, Group, Loader, Modal, SegmentedControl, Stack, Text, Textarea } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconLock } from "@tabler/icons-react";
import { useCallback, useEffect, useState } from "react";
import { api, ApiError, formatDateTime, type Me, type Task } from "../api";
import { navigate } from "../router";
import { useCity } from "../shell";

/**
 * Aufgabenliste (KONZEPT.md, Abschnitt 9): entsteht durch Alarmregeln und die Sicherheits-Übersicht. Admins erledigen Aufgaben (mit Notiz) und
 * schalten automatisch gesperrte MCPs wieder ein (mit Begründung). Prüfer lesen.
 */

export function TasksPage({ me }: { me: Me }) {
  const canEdit = me.user.role === "admin";
  const { reload: reloadCity } = useCity();
  const [filter, setFilter] = useState<"open" | "all">("open");
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [closing, setClosing] = useState<Task | null>(null);
  const [enabling, setEnabling] = useState<Task | null>(null);

  const load = useCallback(async () => {
    try {
      setTasks((await api.get<{ tasks: Task[] }>(`/api/admin/tasks?status=${filter}`)).tasks);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    await Promise.all([load(), reloadCity()]);
  };

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Aufgaben entstehen, wenn eine Alarmregel auslöst und „Aufgabe“ als Aktion hat, und bei jeder automatischen Sperre eines MCP. Löst dieselbe Regel für
        denselben Betroffenen erneut aus, bekommt die offene Aufgabe einen Vermerk. Laufen Punkte der Sicherheits-Übersicht ab, erinnert eine Aufgabe daran. Sie
        schließt sich selbst, sobald alles neu bestätigt ist.
      </Text>
      <SegmentedControl
        w="fit-content"
        value={filter}
        onChange={(value) => setFilter(value as "open" | "all")}
        data={[
          { value: "open", label: "Offen" },
          { value: "all", label: "Alle" },
        ]}
      />
      {error && <Alert color="red">{error}</Alert>}
      {!tasks ? (
        <Center py="xl">
          <Loader />
        </Center>
      ) : tasks.length === 0 ? (
        <Text c="dimmed" size="sm">
          {filter === "open" ? "Keine offenen Aufgaben." : "Noch keine Aufgaben."}
        </Text>
      ) : (
        tasks.map((task) => (
          <TaskCard key={task.id} task={task} canEdit={canEdit} onClose={() => setClosing(task)} onEnable={() => setEnabling(task)} />
        ))
      )}

      <TextModal
        opened={closing !== null}
        title="Aufgabe erledigen"
        description={
          closing?.lockedMcps.some((mcp) => mcp.stillLocked)
            ? "Der MCP bleibt gesperrt, wenn Sie ihn nicht vorher wieder einschalten. Auch das ist eine Entscheidung; die Aufgabe zeigt es an."
            : "Was ist geschehen? Die Notiz steht in der Aufgabe und im Protokoll."
        }
        label="Notiz"
        placeholder="z.B. Mit der Person gesprochen, war ein Export."
        submitLabel="Erledigt"
        onClose={() => setClosing(null)}
        onSubmit={async (note) => {
          await api.post(`/api/admin/tasks/${closing!.id}/done`, { note });
          notifications.show({ color: "brand", message: "Aufgabe erledigt." });
          setClosing(null);
          await refresh();
        }}
      />
      <TextModal
        opened={enabling !== null}
        title="MCP wieder einschalten"
        description={
          enabling
            ? `${enabling.lockedMcps.filter((mcp) => mcp.stillLocked).map((mcp) => `„${mcp.name}“`).join(", ")} wieder einschalten. Den eigenen MCP und jeden mit ⚡ gibt danach eine zweite Person frei.`
            : ""
        }
        label="Begründung"
        placeholder="z.B. Passwort vergessen, mit der Person geklärt."
        submitLabel="Wieder einschalten"
        onClose={() => setEnabling(null)}
        onSubmit={async (reason) => {
          const result = await api.post<{ results: { mcp: string; status: "active" | "pending" }[] }>(`/api/admin/tasks/${enabling!.id}/enable-mcps`, { reason });
          const pending = result.results.filter((entry) => entry.status === "pending");
          notifications.show({
            color: "brand",
            message: pending.length
              ? `Wartet auf die Freigabe durch eine zweite Person: ${pending.map((entry) => entry.mcp).join(", ")}.`
              : "MCP wieder eingeschaltet. Verbundene KI-Werkzeuge funktionieren sofort wieder.",
          });
          setEnabling(null);
          await refresh();
        }}
      />
    </Stack>
  );
}

function TaskCard({ task, canEdit, onClose, onEnable }: { task: Task; canEdit: boolean; onClose: () => void; onEnable: () => void }) {
  const { details } = task;
  const locked = task.lockedMcps.filter((mcp) => mcp.stillLocked);
  const automatic = task.rule === "security_expired";
  const subjectLink = details.sourceId ? `/?quelle=${details.sourceId}` : details.userId ? `/?person=${details.userId}` : null;
  const logSubject = details.mcpId ?? details.userId ?? details.sourceId;
  const logLink = logSubject
    ? `/protokoll?${new URLSearchParams({
        betroffen: logSubject,
        ...(details.windowFrom ? { von: details.windowFrom } : {}),
        ...(details.windowTo ? { bis: new Date(new Date(details.windowTo).getTime() + 5 * 60_000).toISOString() } : {}),
        titel: details.mcpName ? `MCP „${details.mcpName}“` : (details.userLabel ?? details.sourceName ?? ""),
      })}`
    : null;

  return (
    <Card withBorder padding="md" style={task.status === "done" ? { opacity: 0.75 } : undefined}>
      <Stack gap={8}>
        <Group gap="sm" wrap="nowrap" align="flex-start">
          <Badge variant="light" color={task.status === "open" ? "orange" : "gray"} size="sm" style={{ flexShrink: 0 }}>
            {task.status === "open" ? "offen" : "erledigt"}
          </Badge>
          <Text fw={600} style={{ flex: 1 }}>
            {task.title}
          </Text>
          <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>
            {formatDateTime(task.createdAt)}
          </Text>
        </Group>
        {details.measured && (
          <Text size="sm">
            {!automatic && <span style={{ color: "var(--dt-muted)" }}>Gemessen: </span>}
            {details.measured}
          </Text>
        )}
        {details.condition && (
          <Text size="sm">
            <span style={{ color: "var(--dt-muted)" }}>Schwelle:</span> {details.condition}
          </Text>
        )}
        {task.retriggeredAt.map((at) => (
          <Text key={at} size="sm" c="orange.8">
            Erneut ausgelöst am {formatDateTime(at)}
          </Text>
        ))}
        {task.lockedMcps.map((mcp) => (
          <Group key={mcp.id} gap={6}>
            <IconLock size={14} color={mcp.stillLocked ? "var(--mantine-color-red-6)" : "var(--dt-muted)"} />
            <Text size="sm">
              MCP „{mcp.name}“ ({mcp.userLabel}):{" "}
              {mcp.stillLocked ? <b>gesperrt</b> : mcp.status === "pending" ? "wartet auf Freigabe" : mcp.status === "active" ? "wieder eingeschaltet" : "gesperrt (von Hand)"}
            </Text>
          </Group>
        ))}
        <Group gap="md">
          {automatic && (
            <Anchor size="sm" href="/sicherheit" onClick={(event) => { event.preventDefault(); navigate("/sicherheit"); }}>
              Sicherheits-Übersicht öffnen
            </Anchor>
          )}
          {subjectLink && (
            <Anchor size="sm" href={subjectLink} onClick={(event) => { event.preventDefault(); navigate(subjectLink); }}>
              {details.sourceId ? "Quelle ansehen" : "Person ansehen"}
            </Anchor>
          )}
          {logLink && (
            <Anchor size="sm" href={logLink} onClick={(event) => { event.preventDefault(); navigate(logLink); }}>
              Im Protokoll ansehen
            </Anchor>
          )}
        </Group>
        {task.status === "done" && (
          <Text size="sm" c="dimmed">
            Erledigt {formatDateTime(task.doneAt)} von {task.doneByLabel}: {task.doneNote}
          </Text>
        )}
        {canEdit && task.status === "open" && !automatic && (
          <Group gap="sm">
            {locked.length > 0 && (
              <Button size="compact-sm" variant="default" onClick={onEnable}>
                {locked.length === 1 ? "MCP wieder einschalten" : "MCPs wieder einschalten"}
              </Button>
            )}
            <Button size="compact-sm" onClick={onClose}>
              Erledigen
            </Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}

function TextModal(props: {
  opened: boolean;
  title: string;
  description: string;
  label: string;
  placeholder: string;
  submitLabel: string;
  onClose: () => void;
  onSubmit: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (props.opened) {
      setText("");
      setError(null);
    }
  }, [props.opened]);
  return (
    <Modal opened={props.opened} onClose={props.onClose} title={props.title}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await props.onSubmit(text.trim());
          } catch (err) {
            setError(err instanceof ApiError ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Stack>
          <Text size="sm">{props.description}</Text>
          <Textarea label={props.label} placeholder={props.placeholder} required autosize minRows={2} value={text} onChange={(event) => setText(event.currentTarget.value)} data-autofocus />
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="flex-end">
            <Button variant="subtle" onClick={props.onClose}>
              Abbrechen
            </Button>
            <Button type="submit" loading={busy} disabled={!text.trim()}>
              {props.submitLabel}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
