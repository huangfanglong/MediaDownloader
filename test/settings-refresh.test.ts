/**
 * Changing naming settings while pages are open: what a page answers late must not undo it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem, TabMeta } from "../src/core/types.js";
import type { Envelope } from "../src/extension/gateways.js";
import { MediaDownloaderService, PERSISTENT_KEY } from "../src/extension/service-worker.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { decodeState } from "../src/settings/local.js";
import { composeFilename } from "../src/transfer/save.js";
import { buildPlan } from "../src/plan/build.js";
import { createFakeGateway, flush, sniffDetails } from "./helpers/service-harness.js";
import { createFetch } from "./helpers/transfer-fakes.js";

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const RULES = (selector: string, directory: string): string =>
  JSON.stringify({ max_length: 64, template: "%title", rule: [{ url: "site.test", template: "%selector", selector, directory }] });

/** A service whose pages answer only when the test lets them. */
async function open() {
  const gateway = createFakeGateway("https://site.test/watch", new Map());
  const page = { url: "https://site.test/watch", heading: "Episode 1", isBroken: false };
  const questions: Array<{ selector: string; answer: () => void }> = [];
  let isSlow = false;
  gateway.tabs.get = async (id) => ({ id, url: page.url, title: "Test Page", windowId: 1 });
  gateway.scripting.executeInTab = async (_tab, _func, args) => {
    const [selector] = args;
    if (page.isBroken) throw new Error("Cannot access contents of the page");
    if (typeof selector !== "string") return { title: page.heading } as never;
    const value = `${page.heading} ${selector}`;
    if (!isSlow) return value as never;
    return new Promise((resolve) => questions.push({ selector, answer: () => resolve(value as never) }));
  };
  const service = new MediaDownloaderService({
    gateway,
    fetchImpl: createFetch(new Map()),
    opfsRoot: async () => undefined,
  });
  await service.start();
  const detect = (name: string): Promise<void> =>
    gateway.triggerResponseStarted(sniffDetails(`https://cdn.test/${name}`, "video/mp4", { type: "media" }));
  await detect("a.mp4");
  isSlow = true;
  const send = (name: string, data: unknown): Promise<void> =>
    service.handleMessage({ msg: { name, data }, channel: Channel.FromContentToService } as Envelope);
  /** Where a download started now would be saved. */
  const target = (): string => {
    const entry = service.getSession().discovered.get(7);
    const plan = buildPlan({
      media: [...(entry?.media.values() ?? [])][0] as MediaItem,
      meta: entry?.meta as TabMeta,
      audioOnly: false,
      preferredAudioStrategy: "original",
      preferredAudioLanguages: new Set(),
      preferredAvMuxer: "mp4",
      downloadDirectory: service.getSettings().download_directory,
      subtitleLanguages: new Set(),
    });
    return plan.tag === "Ok" ? composeFilename(plan.value) : plan.error;
  };
  return {
    service, gateway, page, questions, detect, target,
    setFolder: (folder: string) => send(MSG.contentToService.MutSettings, { download_directory: folder }),
    setRules: (rules: string) => send(MSG.contentToService.UpdateSmartnaming, rules),
  };
}

describe("naming settings changed while a page is open", () => {
  it("apply at once, even when the page never answers", async () => {
    const app = await open();
    void app.setFolder("Clips");
    await flush();
    expect(app.target()).toBe("Clips/Episode 1.mp4");
    void app.setRules(RULES("h1", "Shows"));
    await flush();
    expect(app.questions).toHaveLength(1);
    expect(app.target()).toMatch(/^Clips\/Shows\//u);
    const stored = await app.gateway.storage.local.get(PERSISTENT_KEY);
    expect(decodeState(stored[PERSISTENT_KEY]).smartnaming.source).toBe(RULES("h1", "Shows"));
    app.service.stop();
  });

  it("reach the page's entry although new media replaced it in the meantime", async () => {
    const app = await open();
    const changed = app.setRules(RULES("h1", "Shows"));
    await vi.waitFor(() => expect(app.questions).toHaveLength(1));
    await app.detect("b.mp4");
    app.questions[0]?.answer();
    await changed;
    expect(app.service.getSession().discovered.get(7)?.media.size).toBe(2);
    expect(app.target()).toBe("Shows/Episode 1 h1.mp4");
    app.service.stop();
  });

  it("keep the newest rule when the pages answer in the wrong order", async () => {
    const app = await open();
    const first = app.setRules(RULES("h1", "Old"));
    await vi.waitFor(() => expect(app.questions).toHaveLength(1));
    const second = app.setRules(RULES("h2", "New"));
    await vi.waitFor(() => expect(app.questions).toHaveLength(2));
    app.questions[1]?.answer();
    await second;
    expect(app.target()).toBe("New/Episode 1 h2.mp4");
    // The answer to the outdated question comes last and is asked again under the newest rule.
    app.questions[0]?.answer();
    await vi.waitFor(() => expect(app.questions).toHaveLength(3));
    expect(app.questions[2]?.selector).toBe("h2");
    app.questions[2]?.answer();
    await first;
    expect(app.target()).toBe("New/Episode 1 h2.mp4");
    app.service.stop();
  });

  it("keep the title and the element of a page that cannot be asked again", async () => {
    const app = await open();
    const named = app.setRules(RULES("h1", "Shows"));
    await vi.waitFor(() => expect(app.questions).toHaveLength(1));
    app.questions[0]?.answer();
    await named;
    app.page.isBroken = true;
    await app.setFolder("Clips");
    expect(app.target()).toBe("Clips/Shows/Episode 1 h1.mp4");
    expect(app.service.panelSnapshot().page_title).toBe("Episode 1");
    // Another element was never seen, so there is nothing to keep for it: the title takes over.
    await app.setRules(RULES("h2", "Shows"));
    expect(app.service.getSession().discovered.get(7)?.meta?.smartnaming_rule.selector).toBeNull();
    expect(app.service.panelSnapshot().page_title).toBe("Episode 1");
    app.service.stop();
  });

  it("do not give the next page the name of the one before", async () => {
    const app = await open();
    const changed = app.setRules(RULES("h1", "Shows"));
    await vi.waitFor(() => expect(app.questions).toHaveLength(1));
    app.page.heading = "Episode 2";
    app.gateway.triggerTabUpdated(7, { url: "https://site.test/watch/2" });
    const found = app.detect("c.mp4");
    await vi.waitFor(() => expect(app.questions).toHaveLength(2));
    app.questions[1]?.answer();
    await found;
    await vi.waitFor(() => expect(app.target()).toBe("Shows/Episode 2 h1.mp4"));
    app.questions[0]?.answer(); // "Episode 1 h1"
    await changed;
    expect(app.target()).toBe("Shows/Episode 2 h1.mp4");
    app.service.stop();
  });
});
