import { describe, expect, it } from "vitest";
import type { Classification } from "../src/connectors/types.js";
import { objectCapabilities } from "../src/mcp/grants.js";
import { areaCapabilities } from "../src/mcp/limits.js";
import { classificationLock, lockReason, nothingClassified, sourceLock } from "../ui/src/city/lock.js";

const of = (classification: Classification, missing = false) => ({ classification, missing });

describe("Einstufung schlägt Rechte", () => {
  it("sperrt alle Schalter der Bereiche und Personen, solange nicht eingestuft oder gesperrt", () => {
    const source = { kind: "nextcloud" as const, accessLevel: "execute" as const };
    for (const classification of ["unclassified", "blocked", "public", "internal", "personal"] as const) {
      const object = { classification, missingSince: null, metadata: {}, kind: "folder" };
      const lock = classificationLock({ classification });
      const area = areaCapabilities(object, source);
      const person = objectCapabilities(object, source);
      // Anzeige und Server nennen denselben Grund.
      expect([area.readReason, area.writeReason, area.executeReason]).toEqual(lock ? [lock, lock, lock] : [null, area.writeReason, area.executeReason]);
      expect(area.canRead).toBe(lock === null);
      expect(person.readReason).toBe(lock);
    }
  });

  it("sperrt eine ganze Quelle nur, wenn nichts darin freigegeben ist", () => {
    expect(sourceLock([of("unclassified"), of("blocked")])).toBe("erst einstufen");
    expect(sourceLock([of("blocked"), of("blocked")])).toContain("gesperrt");
    expect(sourceLock([of("unclassified"), of("internal")])).toBeNull();
    expect(sourceLock([of("unclassified"), of("internal", true)])).toBe("erst einstufen");
    expect(sourceLock([])).toBeNull();
  });

  it("bietet zuerst die Einstufung an, solange nichts eingestuft ist; auch „gesperrt“ ist eine Einstufung", () => {
    expect(nothingClassified([of("unclassified"), of("internal", true)])).toBe(true);
    expect(nothingClassified([of("unclassified"), of("blocked")])).toBe(false);
    expect(nothingClassified([])).toBe(false);
  });

  it("nennt ein ruhendes Recht", () => {
    expect(lockReason(of("blocked"), true)).toContain("ruht");
    expect(lockReason(of("blocked"), false)).not.toContain("ruht");
    expect(lockReason(of("public"), true)).toBeNull();
  });
});
