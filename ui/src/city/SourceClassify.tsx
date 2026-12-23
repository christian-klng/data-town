import { Button, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconTags } from "@tabler/icons-react";
import { type Classification, type CitySource } from "../api";
import { navigate } from "../router";
import { planBulk } from "./classify";
import { ClassBadges, InfoLabel } from "./parts";
import { objectNames, useClassify } from "./useClassify";

/** Statt der Bereiche, solange in der Quelle noch nichts eingestuft ist: alles mit einem Klick oder einzeln auf der Seite. */
export function SourceClassify({ source, canEdit }: { source: CitySource; canEdit: boolean }) {
  const { busy, runPlan } = useClassify();
  const objects = source.objects.filter((object) => !object.missing);
  const suggested = objects.filter((object) => object.suggestion);
  const help =
    `${objects.length === 1 ? "1 Objekt ist" : `${objects.length} Objekte sind`} für die KI gesperrt. Rechte lassen sich erst nach der Einstufung vergeben.` +
    (canEdit ? " Ein Klick auf eine Stufe stuft die ganze Quelle ein." : "");
  const openPage = () => navigate(`/einstufung?quelle=${source.id}`);

  const pick = (value: Classification) => {
    const plan = planBulk(objects, value);
    // Alle Objekte haben einen strengeren Vorschlag: nicht pauschal darüber hinweggehen.
    if (plan.overwrites) {
      notifications.show({ color: "orange", message: `${source.name}: Die Namen deuten auf eine strengere Stufe hin. Bitte einzeln einstufen.` });
      openPage();
    } else void runPlan(source.name, value, plan);
  };

  return (
    <div className="dt-classify-source">
      <InfoLabel info={help}>
        <Text fw={600}>Noch nicht eingestuft</Text>
      </InfoLabel>
      {canEdit && (
        <ClassBadges name={source.name} value="unclassified" editable busy={busy} choosing={false} onChoose={() => undefined} onPick={pick} />
      )}
      {canEdit && suggested.length > 0 && (
        <Text size="xs" c="dimmed">
          Besser einzeln einstufen, der Name deutet auf eine strengere Stufe hin: {objectNames(suggested)}.
        </Text>
      )}
      <Button size="xs" variant="default" leftSection={<IconTags size={14} />} onClick={openPage} title={canEdit ? "Ordner und Objekte einzeln einstufen" : undefined}>
        Einstufung
      </Button>
    </div>
  );
}
