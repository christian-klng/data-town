import { Button, Group } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { api, ApiError, CLASSIFICATION_LABELS, type Classification, type CityObject } from "../api";
import { useCity } from "../shell";
import { undoSteps, type BulkPlan, type ClassifyValue } from "./classify";

/** So viele Objekte nimmt die Schnittstelle auf einmal an. */
const MAX_IDS = 1000;
/** Nur die letzte Änderung lässt sich zurücknehmen, sonst überschreibt ein älterer Hinweis eine neuere. */
let undoNotice: string | null = null;

/** Höchstens drei Namen, der Rest als Anzahl. */
export const objectNames = (objects: CityObject[]) =>
  objects.length > 3 ? `${objects.slice(0, 3).map((object) => object.name).join(", ")} und ${objects.length - 3} weitere` : objects.map((object) => object.name).join(", ");

/** Einstufen mit Hinweis zum Rückgängigmachen, für die Seite „Einstufung“ und das Quellen-Popup. */
export function useClassify() {
  const { reload } = useCity();
  const [busy, setBusy] = useState(false);

  const send = async (steps: { ids: string[]; classification: ClassifyValue }[]) => {
    setBusy(true);
    try {
      for (const { ids, classification } of steps)
        for (let start = 0; start < ids.length; start += MAX_IDS)
          await api.post("/api/admin/objects/classify", { ids: ids.slice(start, start + MAX_IDS), classification });
      return true;
    } catch (err) {
      notifications.show({ color: "red", message: err instanceof ApiError ? err.message : String(err) });
      return false;
    } finally {
      await reload();
      setBusy(false);
    }
  };

  const classify = async (objects: CityObject[], classification: ClassifyValue, message: string) => {
    const undo = undoSteps(objects);
    if (undoNotice) notifications.hide(undoNotice);
    if (!(await send([{ ids: objects.map((object) => object.id), classification }]))) return;
    const id = notifications.show({
      color: "brand",
      autoClose: 10_000,
      message: (
        <Group justify="space-between" wrap="nowrap" gap="sm">
          <span>{message}</span>
          <Button
            size="compact-sm"
            variant="default"
            style={{ flexShrink: 0 }}
            onClick={async () => {
              notifications.hide(id);
              if (await send(undo)) notifications.show({ color: "brand", message: "Rückgängig gemacht." });
            }}
          >
            Rückgängig
          </Button>
        </Group>
      ),
    });
    undoNotice = id;
  };

  const runPlan = (sourceName: string, value: Classification, plan: BulkPlan<CityObject>) =>
    classify(
      plan.targets,
      value,
      `${sourceName}: ${plan.affected} ${plan.affected === 1 ? "Objekt" : "Objekte"} eingestuft als ${CLASSIFICATION_LABELS[value]}.` +
        (plan.skipped.length > 0 ? ` Wegen eines strengeren Vorschlags noch offen: ${objectNames(plan.skipped)}.` : ""),
    );

  return { busy, classify, runPlan };
}
