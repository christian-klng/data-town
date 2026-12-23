import { describe, expect, it } from "vitest";
import { planBulk, undoSteps, type Classifiable } from "../ui/src/city/classify.js";

const object = (id: string, fields: Partial<Classifiable> = {}): Classifiable =>
  ({ id, parentId: null, inherited: false, classification: "unclassified", suggestion: null, ...fields });
const ids = (objects: Classifiable[]) => objects.map((entry) => entry.id);

describe("Ganze Quelle einstufen", () => {
  it("stuft nur offene Objekte ein, erbende Unterordner zählen mit", () => {
    const plan = planBulk(
      [object("a"), object("b", { classification: "public" }), object("c", { parentId: "a", inherited: true }), object("d", { parentId: "a" })],
      "internal",
    );
    expect(ids(plan.targets)).toEqual(["a", "d"]);
    expect(plan.affected).toBe(3);
    expect(plan.overwrites).toBe(false);
  });

  it("lässt Objekte mit strengerem Vorschlag samt Unterordnern offen", () => {
    const objects = [object("a"), object("kunden", { suggestion: "personal" }), object("x", { parentId: "kunden", inherited: true })];
    const plan = planBulk(objects, "internal");
    expect(ids(plan.targets)).toEqual(["a"]);
    expect(ids(plan.skipped)).toEqual(["kunden"]);
    expect(plan.affected).toBe(1);
    expect(ids(planBulk(objects, "personal").targets)).toEqual(["a", "kunden"]);
  });

  it("ändert vorhandene Stufen nur mit Rückfrage und lässt eigene Stufen von Unterordnern stehen", () => {
    const plan = planBulk(
      [object("a", { classification: "internal" }), object("b", { classification: "public", parentId: "a" }), object("c", { classification: "blocked" })],
      "blocked",
    );
    expect(ids(plan.targets)).toEqual(["a"]);
    expect(plan.affected).toBe(1);
    expect(plan.overwrites).toBe(true);
  });

  it("fragt nach, wenn nur noch Objekte mit strengerem Vorschlag offen sind", () => {
    const plan = planBulk([object("kunden", { suggestion: "personal" })], "public");
    expect(ids(plan.targets)).toEqual(["kunden"]);
    expect(plan.overwrites).toBe(true);
  });

  it("stellt den alten Stand wieder her, auch „geerbt“", () => {
    expect(undoSteps([object("a"), object("b", { inherited: true, classification: "public" }), object("c")])).toEqual([
      { ids: ["a", "c"], classification: "unclassified" },
      { ids: ["b"], classification: "inherit" },
    ]);
  });
});
