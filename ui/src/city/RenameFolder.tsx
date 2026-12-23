import { ActionIcon, Button, Group, Popover, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPencil } from "@tabler/icons-react";
import { useState } from "react";
import { api, ApiError, type CityObject } from "../api";
import { useCity } from "../shell";

/** Ordner, deren Namen der Anbieter nicht nennt (Miro-Bereiche): Ein Admin benennt sie hier. */
export const canRename = (object: CityObject) => object.kind === "space" && !object.missing;

export function RenameFolder({ object }: { object: CityObject }) {
  const { reload } = useCity();
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      await api.patch(`/api/admin/objects/${object.id}`, { name });
      setName(null);
      await reload();
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover opened={name !== null} onChange={(opened) => !opened && setName(null)} width={280} position="bottom-start" withArrow shadow="md" trapFocus>
      <Popover.Target>
        <ActionIcon size="sm" variant="subtle" color="gray" aria-label={`${object.name} umbenennen`} title="Bereich umbenennen" onClick={() => setName(name === null ? object.name : null)}>
          <IconPencil size={13} />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown p="sm">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <TextInput size="xs" label="Name des Bereichs" value={name ?? ""} onChange={(event) => setName(event.currentTarget.value)} onFocus={(event) => event.currentTarget.select()} maxLength={100} data-autofocus />
          <Text size="xs" c="dimmed" mt={6}>
            Miro nennt den Namen nicht. Ihrer gilt nur in Data Town, die KI sieht ihn vor dem Namen jedes Boards.
          </Text>
          <Group justify="flex-end" mt="xs">
            <Button size="xs" type="submit" loading={busy} disabled={!name?.trim()}>
              Speichern
            </Button>
          </Group>
        </form>
      </Popover.Dropdown>
    </Popover>
  );
}
