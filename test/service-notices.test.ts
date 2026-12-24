/**
 * What the user is told about a download: badge, notices, history and the settings that apply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadPlan, MediaItem, TabMeta } from "../src/core/types.js";
import { itemFromHint } from "../src/extension/content-script.js";
import type { Envelope } from "../src/extension/gateways.js";
import { MediaDownloaderService } from "../src/extension/service-worker.js";
import type { WorkerClient } from "../src/extension/worker-client.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { REBUILD_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { encode } from "../src/protocol/serde.js";
import type { FetchLike } from "../src/transfer/fetch.js";
import {
  createFakeGateway,
  createHarness,
  doDownloadEnvelope,
  sniffDetails,
  type FakeGateway,
} from "./helpers/service-harness.js";
import { createFetch } from "./helpers/transfer-fakes.js";

const START = 1_700_000_000_000;

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:notice");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const command = (name: string, data: unknown): Envelope =>
  ({ msg: { name, data }, channel: Channel.FromContentToService }) as Envelope;

/** A started service with a worker that records its plans instead of downloading. */
async function startService(files: Record<string, string> = {}, fetchImpl?: FetchLike) {
  const clock = { now: START };
  const plans: DownloadPlan[] = [];
  const gateway = createFakeGateway("https://site.test/watch", new Map());
  const service = new MediaDownloaderService({
    gateway,
    fetchImpl: fetchImpl ?? createFetch(new Map(Object.entries(files))),
    now: () => clock.now,
    opfsRoot: async () => undefined,
    workerClient: {
      download: async (plan: DownloadPlan) => {
        plans.push(plan);
        throw new Error("not downloaded in this test");
      },
      cancel: () => undefined,
      abort: () => undefined,
      dispose: () => undefined,
    } as unknown as WorkerClient,
  });
  await service.start();
  const media = (): MediaItem[] => [...service.getEngine().mediaForTab(7).values()];
  const meta = (): TabMeta => service.getSession().discovered.get(7)?.meta as TabMeta;
  const badge = (): string | undefined => gateway.badgeTextLog.at(-1);
  const poll = (instance: string) => service.handleMessage(command(REBUILD_MESSAGES.RequestSession, { instance }));
  const notices = (): Array<string | undefined> => service.panelSnapshot().notifications.map((row) => row.message);
  return { service, gateway, clock, plans, media, meta, badge, poll, notices };
}

async function detect(gateway: FakeGateway, ...names: string[]): Promise<void> {
  for (const name of names) {
    const type = name.endsWith(".mpd") ? "application/dash+xml" : name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4";
    await gateway.triggerResponseStarted(sniffDetails(`https://cdn.test/${name}`, type, { type: "media" }));
  }
}

const LOCKED = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:6,\ns0.ts\n#EXT-X-ENDLIST';

describe("notices and the toolbar badge", () => {
  it("count as news until a panel has shown them, and are gone once that panel is closed", async () => {
    const app = await startService({ "https://cdn.test/locked.m3u8": LOCKED });
    await detect(app.gateway, "locked.m3u8", "a.mp4");
    await vi.waitFor(() => expect(app.badge()).toBe("2"));
    const locked = app.media().find((item) => item.encryption !== undefined) as MediaItem;
    expect(app.service.panelSnapshot().media.find((row) => row.hash === locked.hash)?.download_disabled_reason).toBe(
      "Encrypted streams (AES-128) are not supported",
    );

    await app.gateway.deliverToService(doDownloadEnvelope(locked, app.meta()));
    expect(app.notices()).toEqual(["Encrypted streams (AES-128) are not supported"]);
    expect(app.plans).toEqual([]);
    expect(app.badge()).toBe("1");

    await app.poll("panel-1");
    expect(app.badge()).toBe("2");
    for (let poll = 0; poll < 10; poll += 1) {
      app.clock.now += 2_000;
      await app.poll("panel-1");
    }
    expect(app.notices()).toHaveLength(1);

    app.clock.now += 60_000;
    await app.poll("panel-2");
    expect(app.notices()).toEqual([]);
    app.service.stop();
  });

  it("show the latest result even when it repeats an older one", async () => {
    const app = await startService({ "https://cdn.test/locked.m3u8": LOCKED });
    await detect(app.gateway, "locked.m3u8", "a.mp4");
    const [locked, plain] = [true, false].map((wanted) =>
      app.media().find((item) => (item.encryption !== undefined) === wanted),
    ) as [MediaItem, MediaItem];
    for (const item of [locked, plain, locked]) {
      await app.gateway.deliverToService(doDownloadEnvelope(item, app.meta()));
      await vi.waitFor(() => expect(app.service.getSession().downloading.size).toBe(0));
    }
    expect(app.notices()).toHaveLength(2);
    expect(app.notices().at(-1)).toMatch(/AES-128/u);
    app.service.stop();
  });
});

describe("settings that apply to a page already open", () => {
  it("uses a changed folder for media found before the change", async () => {
    const app = await startService();
    await detect(app.gateway, "a.mp4");
    await app.service.handleMessage(command(MSG.contentToService.MutSettings, { download_directory: "Clips" }));
    await app.gateway.deliverToService(doDownloadEnvelope(app.media()[0] as MediaItem, app.meta()));
    await vi.waitFor(() => expect(app.plans).toHaveLength(1));
    expect(app.plans[0]?.subdir).toBe("Clips/");
    app.service.stop();
  });

  it("carries the chosen quality over to the HLS source of the same video", async () => {
    const app = await startService();
    const hint = itemFromHint(
      {
        url: "https://cdn.test/1080.mp4",
        hls_url: "https://cdn.test/master.m3u8",
        kind: "file",
        source: "player-response",
        variants: [
          { url: "https://cdn.test/1080.mp4", height: 1080, width: 1920, demuxer: "mp4" },
          { url: "https://cdn.test/720.mp4", height: 720, width: 1280, demuxer: "mp4" },
        ],
      } as never,
      "https://site.test/watch",
    );
    await app.gateway.deliverToService({
      msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(hint) } },
      channel: Channel.FromInjectedToService,
    } as Envelope);
    const [item] = app.media();
    await app.gateway.deliverToService(
      doDownloadEnvelope(item as MediaItem, app.meta(), { source: "hls", preferred_entry: 1 }),
    );
    await vi.waitFor(() => expect(app.plans).toHaveLength(1));
    expect(app.plans[0]).toMatchObject({ url: new URL("https://cdn.test/master.m3u8"), preferred_height: 720 });
    app.service.stop();
  });
});

describe("a finished download", () => {
  const finish = async (options: { missing: number; incognito?: boolean }) => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: ["#EXTM3U", ...Array.from({ length: 40 }, (_, index) => `#EXTINF:6,\nseg${index}.ts`), "#EXT-X-ENDLIST"].join("\n"),
      segmentPrefix: "https://cdn.test/1080/",
      segments: 40 - options.missing,
    });
    const { service, gateway } = harness;
    const tab = gateway.tabs.get;
    gateway.tabs.get = async (id) => ({ ...(await tab(id)), id, incognito: options.incognito === true });
    await service.start();
    await service.handleMessage(command(MSG.contentToService.MutSettings, { history_days: 30 }));
    await service.handleMessage(
      command(MSG.contentToService.MutSettings, { show_desktop_notifications_private: true }),
    );
    await gateway.triggerResponseStarted(sniffDetails("https://cdn.test/master.m3u8", "application/vnd.apple.mpegurl"));
    const { media, meta } = service.getSession().discovered.get(7) as { media: Map<string, MediaItem>; meta: TabMeta };
    await gateway.deliverToService(doDownloadEnvelope([...media.values()][0] as MediaItem, meta));
    await vi.waitUntil(() => service.getSession().transient_history.length === 1, { timeout: 8_000 });
    service.stop();
    return harness;
  };

  it("is not called complete when parts of it are missing", async () => {
    const { service, gateway } = await finish({ missing: 1 });
    const [notice] = [...service.getSession().notifications.values()];
    const saved = gateway.downloadRequestsLog[0]?.filename;
    expect(notice).toMatchObject({
      type: "download_incomplete",
      message: `${saved}: 1 of 40 parts could not be downloaded, about 0:06`,
    });
    expect(gateway.notificationLog[0]).toMatchObject({ title: "Download incomplete", message: notice?.message });
  });

  it("can be cleared from the notices whatever it was called, unlike a failure", async () => {
    const { service } = await finish({ missing: 1 });
    const { notifications } = service.getSession();
    notifications.set("live", { type: "download_live_part", message: "show.m2ts" });
    notifications.set("failed", { type: "download_error", details: "HTTP 404" });
    await service.handleMessage(command(MSG.contentToService.ClearCompleted, null));
    expect([...notifications.keys()]).toEqual(["failed"]);
  });

  it("is written to the stored history only outside private windows", async () => {
    expect((await finish({ missing: 0 })).service.getSettings().downloaded.size).toBe(1);
    expect((await finish({ missing: 0, incognito: true })).service.getSettings().downloaded.size).toBe(0);
  });
});

describe("the daily rules file", () => {
  const RULES = /rules/u;
  const start = async (gateway: FakeGateway, fetchImpl: FetchLike) => {
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl,
      now: () => START,
      opfsRoot: async () => undefined,
      refreshRemoteRuleset: true,
    });
    await service.start();
    return service;
  };

  it("does not hold up detection, and is not asked for again by the next worker", async () => {
    const gateway = createFakeGateway("https://site.test/watch", new Map());
    const requests: Array<{ url: string; credentials?: string }> = [];
    /** A server that accepts the connection and never answers. */
    const silent: FetchLike = (url, init) => {
      requests.push({ url, credentials: init?.credentials });
      return new Promise(() => undefined);
    };
    const first = await start(gateway, silent);
    await detect(gateway, "a.mp4");
    expect(first.getEngine().mediaForTab(7).size).toBe(1);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ url: expect.stringMatching(RULES), credentials: "omit" });
    first.stop();

    (await start(gateway, silent)).stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toHaveLength(1);
  });
});
