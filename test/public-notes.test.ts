import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { githubConnector } from "../src/connectors/github/index.js";
import { imapConnector } from "../src/connectors/imap/index.js";
import { miroConnector } from "../src/connectors/miro/index.js";
import { nextcloudConnector } from "../src/connectors/nextcloud/index.js";
import { notionConnector } from "../src/connectors/notion/index.js";
import type { Connector, ConnectorContext, DiscoveredObject } from "../src/connectors/types.js";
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

  /** Synchronisiert gegen eine feste Antwort und liefert den Hinweis pro Objekt. */
  const notesFrom = async (connector: Connector, answer: unknown) => {
    const ctx = {
      source: { config: {} },
      credentials: { accessToken: async () => "token" },
      fetch: async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }),
    } as unknown as ConnectorContext;
    const found = (await connector.listObjects!(ctx)) as DiscoveredObject[];
    return Object.fromEntries(found.map((entry) => [entry.name, connector.publicNote!(entry)]));
  };

  it("Notion: im Web veröffentlichte Seiten und Datenbanken", async () => {
    const title = (text: string) => [{ plain_text: text }];
    const page = (id: string, fields: object) => ({ object: "page", id, parent: { type: "workspace" }, properties: { Name: { type: "title", title: title(id) } }, ...fields });
    const notes = await notesFrom(notionConnector, {
      results: [
        page("Blog", { public_url: "https://acme.notion.site/blog" }),
        page("Intern", { public_url: null }),
        page("Alt", {}),
        { object: "database", id: "db", parent: { type: "workspace" }, title: title("Termine"), public_url: "https://acme.notion.site/termine" },
      ],
      has_more: false,
      next_cursor: null,
    });
    expect(notes).toEqual({ Blog: "In Notion im Web veröffentlicht", Intern: null, Alt: null, Termine: "In Notion im Web veröffentlicht" });
  });

  it("Miro: nur öffentlicher Zugriff per Link, nicht der für Team oder Firma", async () => {
    const board = (name: string, sharingPolicy?: object) => ({ id: name, name, ...(sharingPolicy ? { policy: { sharingPolicy } } : {}) });
    const notes = await notesFrom(miroConnector, {
      data: [
        board("Offen", { access: "view" }),
        board("Schreibbar", { access: "edit", accessPasswordRequired: true }),
        board("Team", { access: "private", teamAccess: "edit", organizationAccess: "view" }),
        board("Unbekannt"),
      ],
      total: 4,
    });
    expect(notes).toEqual({
      Offen: "In Miro per Link öffentlich: ansehen",
      Schreibbar: "In Miro per Link öffentlich: bearbeiten, mit Passwort",
      Team: null,
      Unbekannt: null,
    });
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
