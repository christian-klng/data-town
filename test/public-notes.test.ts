import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { githubConnector } from "../src/connectors/github/index.js";
import { imapConnector } from "../src/connectors/imap/index.js";
import { nextcloudConnector } from "../src/connectors/nextcloud/index.js";
import type { ConnectorContext, DiscoveredObject } from "../src/connectors/types.js";
import { publicNotes } from "../src/sources/public.js";
import { NC_APP_PASSWORD, NC_USER, startFakeNextcloud, type FakeNextcloud } from "./fake-nextcloud.js";

const object = (id: string, metadata: Record<string, unknown>, parentId: string | null = null) => ({ id, name: id, kind: "folder", metadata, parentId });

describe("Öffentlich in der Quelle", () => {
  it("GitHub: nur ausdrücklich öffentliche Repos", () => {
    const notes = publicNotes(githubConnector, [object("offen", { private: false }), object("privat", { private: true }), object("unbekannt", {})]);
    expect([...notes]).toEqual([["offen", "Bei GitHub öffentlich"]]);
  });

  it("gilt auch für alles unter einem öffentlichen Ordner, nicht darüber", () => {
    const notes = publicNotes(nextcloudConnector, [
      object("A", {}),
      object("A/B", { publicLink: true }, "A"),
      object("A/B/C", { publicLink: false }, "A/B"),
      object("D", { publicLink: false }),
    ]);
    expect(Object.fromEntries(notes)).toEqual({
      "A/B": "Öffentlicher Link in der Nextcloud",
      "A/B/C": "Öffentlicher Link in der Nextcloud (über A/B)",
    });
  });

  it("zeigt nichts bei Quellen, die es nicht melden", () => {
    expect(publicNotes(imapConnector, [object("INBOX", { publicLink: true, private: false })]).size).toBe(0);
  });

  describe("Nextcloud", () => {
    let cloud: FakeNextcloud;
    beforeAll(async () => {
      cloud = await startFakeNextcloud();
      cloud.add("Presse", { dir: true, shareTypes: [0, 3] });
      cloud.add("Presse/Bilder", { dir: true });
      cloud.add("Team", { dir: true, shareTypes: [0] });
      cloud.add("Team/Extern", { dir: true, shareTypes: [3] });
    });
    afterAll(() => cloud.close());

    it("erkennt öffentliche Links auf jeder Ebene, Freigaben an Personen zählen nicht", async () => {
      const ctx = {
        source: { config: { url: cloud.url, user: NC_USER } },
        credentials: { get: async () => ({ appPassword: NC_APP_PASSWORD }) },
        fetch,
      } as unknown as ConnectorContext;
      const found = (await nextcloudConnector.listObjects!(ctx)) as DiscoveredObject[];
      expect(Object.fromEntries(found.map((entry) => [entry.name, entry.metadata.publicLink]))).toEqual({
        Presse: true,
        "Presse/Bilder": false,
        Team: false,
        "Team/Extern": true,
      });
    });
  });
});
