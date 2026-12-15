import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaDownloaderService, PERSISTENT_KEY } from "../src/extension/service-worker.js";
import { DownloadWorker } from "../src/extension/download-worker.js";
import { itemFromHint } from "../src/extension/content-script.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { REBUILD_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { decode, encode } from "../src/protocol/serde.js";
import { createDefaultSettings, encodeState } from "../src/settings/local.js";
import type { Envelope } from "../src/extension/gateways.js";
import type { MediaItem } from "../src/core/types.js";
import { createFakeOpfs, createFetch } from "./helpers/transfer-fakes.js";
import {
  FakeChannelHub,
  createFakeGateway,
  createHarness,
  flush,
  fmp4MediaPlaylist,
  sniffDetails,
} from "./helpers/service-harness.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("panel + adapter integration", () => {
  it("registers media reported by the page adapter and serves a panel snapshot", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://site.test/watch", entries);
    const hub = new FakeChannelHub();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => createFakeOpfs().root,
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    const adapterItem = {
      type: "http_playlist",
      hash: "media_hash_adapter",
      is_youtube: false,
      sent_headers: new Headers(),
      playlist: [{ demuxer: "mp4", quality: {}, av: { video: new URL("https://cdn.test/page.mp4"), audio: false } }],
      extension: "mp4",
      discovery_timestamp_ms: 1,
      cache: "default",
    } as MediaItem;
    await gateway.deliverToService({
      msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(adapterItem) } },
      channel: Channel.FromInjectedToService,
    } as Envelope);
    expect(service.getEngine().mediaForTab(7).size).toBe(1);

    await gateway.deliverToService({
      msg: { name: REBUILD_MESSAGES.RequestSession, data: null },
      channel: Channel.FromContentToService,
    } as Envelope);
    const response = gateway.contentSends.at(-1);
    expect(response?.channel).toBe(Channel.FromServiceToContent);
    expect(response?.msg.name).toBe(REBUILD_MESSAGES.SessionSnapshot);
    const snapshot = decode(response?.msg.data) as { media: Array<{ hash: string; label: string }> };
    expect(snapshot.media).toHaveLength(1);
    expect(snapshot.media[0]?.hash).toBe("media_hash_adapter");
    service.stop();
  });

  it("keeps tab metadata and downloads when the page poster URL is relative", async () => {
    const entries = new Map<string, string | Uint8Array>([
      ["https://cdn.test/video.mp4", new Uint8Array(4096).fill(4)],
    ]);
    const gateway = createFakeGateway("https://site.test/watch", entries);
    gateway.scripting.executeInTab = (async () => ({
      title: "Watch",
      thumbnail: "/poster.jpg",
    })) as never;
    const hub = new FakeChannelHub();
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({ channel: hub.endpoint("worker"), fetchImpl: createFetch(entries), openRoot: async () => opfs.root });
    worker.start();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:relative-poster");
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => opfs.root,
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    const hinted = itemFromHint(
      { url: "https://cdn.test/video.mp4", source: "player-response", kind: "file" },
      "https://site.test/watch",
    ) as MediaItem;
    await gateway.deliverToService({
      msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(hinted) } },
      channel: Channel.FromInjectedToService,
    } as Envelope);
    expect(service.getSession().discovered.get(7)?.meta?.thumbnail_url?.href).toBe(
      "https://site.test/poster.jpg",
    );
    await gateway.deliverToService({
      msg: { name: MSG.contentToService.DoDownload, data: { tab_id: 7, media_hash: hinted.hash } },
      channel: Channel.FromContentToService,
    } as Envelope);
    for (let attempt = 0; attempt < 100 && gateway.downloadRequestsLog.length === 0; attempt += 1) {
      await flush();
    }
    expect(gateway.downloadRequestsLog).toHaveLength(1);
    service.stop();
  });
});

describe("MV3 lifecycle hardening", () => {
  it("registers event listeners synchronously (before start resolves)", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://site.test/watch", entries);
    const hub = new FakeChannelHub();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => createFakeOpfs().root,
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    expect(gateway.runtimeHandlerCount()).toBeGreaterThan(0);
    expect(gateway.webRequestHandlerCount()).toBe(2);
    await service.start();
    service.stop();
  });

  it("follows window focus and ignores activation in an unfocused window", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://site.test/watch", entries);
    gateway.tabs.query = async (query) => {
      if (query.windowId === 2) {
        return [{ id: 9, url: "https://site.test/watch", windowId: 2 }];
      }
      return [{ id: 7, url: "https://site.test/watch", windowId: 1 }];
    };
    const hub = new FakeChannelHub();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => createFakeOpfs().root,
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    expect(service.getSession().current_win_tab.tab_id).toBe(7);
    gateway.triggerWindowFocus(2);
    await flush();
    expect(service.getSession().current_win_tab.tab_id).toBe(9);
    gateway.triggerTabActivated(11, 2);
    await flush();
    expect(service.getSession().current_win_tab.tab_id).toBe(11);
    gateway.triggerTabActivated(12, 3);
    await flush();
    expect(service.getSession().current_win_tab.tab_id).toBe(11);
    service.stop();
  });

  it("persists session state JSON-safe so a restarted worker can restore it", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.service.start();
    harness.gateway.triggerSendHeaders({
      requestId: "req-master",
      url: "https://cdn.test/master.m3u8",
      tabId: 7,
      frameId: 0,
      type: "xmlhttprequest",
      timeStamp: 1_700_000_000_000,
      requestHeaders: [],
    });
    await harness.gateway.triggerResponseStarted(
      sniffDetails("https://cdn.test/master.m3u8", "application/vnd.apple.mpegurl"),
    );
    await flush();
    const stored = (await harness.gateway.storage.session.get("global_session_state")) as Record<string, unknown>;
    const serialised = JSON.stringify(stored);
    expect(serialised).toContain("media_hash_");
    harness.service.stop();
  });
  it("rehydrates restored discovery media for the panel and the context menu", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://site.test/watch", entries);
    const makeService = (): MediaDownloaderService => {
      const hub = new FakeChannelHub();
      return new MediaDownloaderService({
        gateway,
        fetchImpl: createFetch(entries),
        opfsRoot: async () => createFakeOpfs().root,
        now: () => 1_700_000_000_000,
        workerClient: new WorkerClient({
          channel: hub.endpoint("service"),
          offscreen: gateway.offscreen,
          offscreenUrl: "chrome-extension://fake/factory/factory.html",
          readyTimeoutMs: 200,
        }),
      });
    };
    const adapterItem = {
      type: "http_playlist",
      hash: "media_hash_restored",
      is_youtube: false,
      sent_headers: new Headers(),
      playlist: [
        { demuxer: "mp4", quality: {}, av: { video: new URL("https://cdn.test/page.mp4"), audio: false } },
      ],
      extension: "mp4",
      discovery_timestamp_ms: 1,
      cache: "default",
    } as MediaItem;

    const first = makeService();
    await first.start();
    await gateway.deliverToService({
      msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(adapterItem) } },
      channel: Channel.FromInjectedToService,
    } as Envelope);
    await flush();
    expect(first.getEngine().mediaForTab(7).size).toBe(1);
    expect(await gateway.storage.session.get("global_session_state")).toBeDefined();
    first.stop();

    // A fresh worker instance restores the persisted session but starts with an empty engine.
    const restarted = makeService();
    await restarted.start();
    expect(restarted.getSession().discovered.get(7)?.media.size).toBe(1);
    expect(restarted.getEngine().mediaForTab(7).size).toBe(1);

    await gateway.deliverToService({
      channel: Channel.FromContentToService,
      msg: { name: REBUILD_MESSAGES.RequestSession, data: { instance: "restarted-panel" } },
    } as unknown as Envelope);
    const snapshot = decode(gateway.contentSends.at(-1)?.msg.data) as {
      media: Array<{ hash: string }>;
    };
    expect(snapshot.media.map((row) => row.hash)).toEqual(["media_hash_restored"]);

    // The context menu projects from the same engine, not from the persisted session map.
    const titles = gateway.contextMenuItems().map((item) => String(item.title));
    expect(titles.some((title) => title.startsWith("Download"))).toBe(true);
    restarted.stop();
  });
  it("never writes captured credential headers to session storage", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/key-master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.service.start();
    const details = sniffDetails("https://cdn.test/key-master.m3u8", "application/vnd.apple.mpegurl");
    harness.gateway.triggerSendHeaders({
      ...details,
      type: "xmlhttprequest",
      requestHeaders: [
        { name: "x-api-key", value: "sk-live-secret" },
        { name: "authorization", value: "Bearer live-secret" },
        { name: "accept", value: "application/vnd.apple.mpegurl" },
      ],
    });
    await harness.gateway.triggerResponseStarted(details);
    await flush();

    const stored = (await harness.gateway.storage.session.get("global_session_state")) as Record<string, unknown>;
    const serialised = JSON.stringify(stored);
    expect(serialised).not.toContain("sk-live-secret");
    expect(serialised).not.toContain("live-secret");
    expect(serialised).toContain("application/vnd.apple.mpegurl");
    harness.service.stop();
  });
});

describe("stored-state repair on boot", () => {
  it("keeps detecting media when the stored state was written with a partial nested field", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.gateway.storage.local.set({
      [PERSISTENT_KEY]: encodeState({
        ...createDefaultSettings(),
        remote_behaviours: { advertize_premium: true },
        default_action_per_hostname: new Map([["Site.TEST", "download_audio"]]),
      } as never),
    });
    await harness.service.start();
    harness.gateway.triggerSendHeaders({
      requestId: "req-master",
      url: "https://cdn.test/master.m3u8",
      tabId: 7,
      frameId: 0,
      type: "xmlhttprequest",
      timeStamp: 1_700_000_000_000,
      requestHeaders: [],
    });
    await harness.gateway.triggerResponseStarted(
      sniffDetails("https://cdn.test/master.m3u8", "application/vnd.apple.mpegurl", {
        initiator: "https://site.test/watch",
      }),
    );
    await flush();
    // The flag lookup inside detection must not throw just because the stored table was partial.
    expect(harness.service.getEngine().mediaForTab(7).size).toBe(1);
    // The restored per-host preference must match the page host it was written for.
    expect(harness.service.getSession().discovered.get(7)?.meta?.default_action).toBe("download_audio");
    harness.service.stop();
  });
});

describe("panel updates without explicit requests", () => {
  it("pushes a session snapshot when media is detected", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.service.start();
    harness.gateway.triggerSendHeaders({
      requestId: "req-master",
      url: "https://cdn.test/master.m3u8",
      tabId: 7,
      frameId: 0,
      type: "xmlhttprequest",
      timeStamp: 1_700_000_000_000,
      requestHeaders: [],
    });
    await harness.gateway.triggerResponseStarted(
      sniffDetails("https://cdn.test/master.m3u8", "application/vnd.apple.mpegurl"),
    );
    await flush();
    const pushed = harness.gateway.contentSends.filter(
      (envelope) => envelope.msg.name === REBUILD_MESSAGES.SessionSnapshot,
    );
    expect(pushed.length).toBeGreaterThan(0);
    const last = pushed.at(-1);
    const snapshot = decode(last?.msg.data) as { media: Array<{ hash: string }> };
    expect(snapshot.media.length).toBeGreaterThan(0);
    harness.service.stop();
  });
});

describe("panel snapshot pushes", () => {
  const pollEnvelope = (instance?: string): Envelope =>
    ({
      channel: Channel.FromContentToService,
      msg: {
        name: REBUILD_MESSAGES.RequestSession,
        data: instance === undefined ? null : { instance },
      },
    }) as unknown as Envelope;

  it("answers a newly opened panel and skips polls that already have the snapshot", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.service.start();
    const pushes = (): number =>
      harness.gateway.contentSends.filter(
        (envelope) => envelope.msg.name === REBUILD_MESSAGES.SessionSnapshot,
      ).length;
    const booted = pushes();

    // A panel opened after the worker's last push identifies itself and gets an answer.
    await harness.gateway.deliverToService(pollEnvelope("panel-a"));
    expect(pushes()).toBe(booted + 1);
    // Its recovery polls do not repeat an identical snapshot.
    await harness.gateway.deliverToService(pollEnvelope("panel-a"));
    expect(pushes()).toBe(booted + 1);

    // A change the panel has not seen yet is answered even without a push.
    harness.service.getSession().notifications.set("notification_1", {
      type: "download_error",
      message: "failed",
    });
    await harness.gateway.deliverToService(pollEnvelope("panel-a"));
    expect(pushes()).toBe(booted + 2);
    await harness.gateway.deliverToService(pollEnvelope("panel-a"));
    expect(pushes()).toBe(booted + 2);

    // A second panel page (new nonce) is answered even though content did not change.
    await harness.gateway.deliverToService(pollEnvelope("panel-b"));
    expect(pushes()).toBe(booted + 3);
    // A poll without a nonce cannot prove the panel is up to date, so it is answered too.
    await harness.gateway.deliverToService(pollEnvelope());
    expect(pushes()).toBe(booted + 4);
    harness.service.stop();
  });

  it("warms the download worker when the panel opens", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 1,
      initBytes: "INIT",
    });
    await harness.service.start();
    const ensureReady = vi.spyOn(WorkerClient.prototype, "ensureReady");

    await harness.gateway.deliverToService({
      channel: Channel.FromContentToService,
      msg: { name: REBUILD_MESSAGES.PrewarmWorker, data: null },
    } as unknown as Envelope);

    expect(ensureReady).toHaveBeenCalledTimes(1);
    harness.service.stop();
  });
});

describe("focus filtering in the panel snapshot (QOL parity)", () => {
  it("shows only the focused media item after the page reports focus", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://www.instagram.com/p/abc", entries);
    const hub = new FakeChannelHub();
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl: createFetch(entries),
      openRoot: async () => opfs.root,
    });
    worker.start();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => opfs.root,
      downloadIdFactory: () => "download_focus",
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    const first = itemFromHint(
      { url: "https://scontent.test/v/t2/f2/m86/A.mp4", source: "resource-entry", kind: "file" },
      "https://www.instagram.com/p/abc",
    );
    const second = itemFromHint(
      { url: "https://scontent.test/v/t2/f2/m86/B.mp4", source: "resource-entry", kind: "file" },
      "https://www.instagram.com/p/abc",
    );
    for (const media of [first, second]) {
      await gateway.deliverToService({
        msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(media) } },
        channel: Channel.FromInjectedToService,
      } as Envelope);
    }
    await gateway.deliverToService({
      msg: {
        name: REBUILD_MESSAGES.MediaFocus,
        data: { urls: ["https://scontent.test/v/t2/f2/m86/B.mp4?efg=1"] },
      },
      channel: Channel.FromContentToService,
    } as Envelope);
    const snapshot = service.panelSnapshot();
    expect(snapshot.media.map((row) => row.hash)).toEqual([second?.hash]);
    expect(gateway.badgeTextLog.at(-1)).toBe("1");
    service.stop();
  });
});

describe("duplicate adapter rows after tab switch (regression)", () => {
  it("keeps one item and refreshes its signed URL when only the signature rotates", async () => {
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway("https://www.youtube.com/watch?v=abc123", entries);
    const hub = new FakeChannelHub();
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl: createFetch(entries),
      openRoot: async () => opfs.root,
    });
    worker.start();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => opfs.root,
      downloadIdFactory: () => "download_dup",
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    const makeHint = (id: string, sig: string) =>
      itemFromHint(
        {
          url: `https://rr1---sn-x.googlevideo.com/videoplayback?id=o-${id}&itag=136&sig=${sig}`,
          audio_url: `https://rr1---sn-x.googlevideo.com/videoplayback?id=o-${id}&itag=140&sig=${sig}`,
          source: "player-response",
          kind: "file",
        },
        "https://www.youtube.com/watch?v=abc123",
      );
    const first = makeHint("A1", "old");
    const second = makeHint("B2", "new");
    for (const media of [first, second]) {
      await gateway.deliverToService({
        msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(media) } },
        channel: Channel.FromInjectedToService,
      } as Envelope);
    }
    const snapshot = service.panelSnapshot();
    expect(snapshot.media).toHaveLength(1);
    const stored = service.getSession().discovered.get(7)?.media.get(first?.hash ?? "");
    const storedVideo = stored?.playlist?.[0]?.av?.video;
    expect(storedVideo !== undefined && storedVideo !== false ? storedVideo.href : undefined).toContain("sig=new");
    service.stop();
  });
});

describe("content-script healing after extension updates", () => {
  it("force-injects the page hook and bridge into tabs that predate the update", async () => {
    const harness = createHarness({
      masterUrl: "https://cdn.test/master.m3u8",
      mediaPlaylistUrl: "https://cdn.test/1080/index.m3u8",
      mediaPlaylist: fmp4MediaPlaylist,
      segmentPrefix: "https://cdn.test/1080/",
      segments: 3,
    });
    await harness.service.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    harness.gateway.injectedFiles.length = 0;
    for (const handler of harness.gateway.installedHandlers) handler({ reason: "update" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const files = harness.gateway.injectedFiles.flatMap((entry) => entry.files);
    expect(files).toContain("page-hook.js");
    expect(files).toContain("content-script.js");
    expect(harness.gateway.injectedFiles.every((entry) => entry.tabId === 7)).toBe(true);
  });
});

describe("manifest preview fallback (non-mainstream/Twitter)", () => {
  it("gives an HLS row the direct video track detected on the same page", async () => {
    const pageUrl = "https://x.com/PaulGolding/status/2111588792050262257/video/1";
    const base = "https://video.twimg.com/amplify_video/2112224026076553216";
    const entries = new Map<string, string | Uint8Array>();
    const gateway = createFakeGateway(pageUrl, entries);
    const hub = new FakeChannelHub();
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl: createFetch(entries),
      openRoot: async () => opfs.root,
    });
    worker.start();
    const service = new MediaDownloaderService({
      gateway,
      fetchImpl: createFetch(entries),
      opfsRoot: async () => opfs.root,
      downloadIdFactory: () => "download_preview",
      now: () => 1_700_000_000_000,
      workerClient: new WorkerClient({
        channel: hub.endpoint("service"),
        offscreen: gateway.offscreen,
        offscreenUrl: "chrome-extension://fake/factory/factory.html",
        readyTimeoutMs: 200,
      }),
    });
    await service.start();
    const hls = itemFromHint(
      { url: `${base}/pl/71FFpZO5ox3DX7Ff.m3u8?tag=16`, source: "player-response", kind: "hls" },
      pageUrl,
    );
    const direct = itemFromHint(
      { url: `${base}/vid/avc1/0/0/576x1024/Jtb05T0cejV2TnkD.mp4`, source: "player-response", kind: "file" },
      pageUrl,
    );
    for (const media of [hls, direct]) {
      await gateway.deliverToService({
        msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(media) } },
        channel: Channel.FromInjectedToService,
      } as Envelope);
    }
    const snapshot = service.panelSnapshot();
    const hlsRow = snapshot.media.find((row) => row.type === "m3u8");
    expect(hlsRow?.preview).toBe(`${base}/vid/avc1/0/0/576x1024/Jtb05T0cejV2TnkD.mp4`);

    const secondBase = "https://video.twimg.com/amplify_video/9999999999999999999";
    const secondDirect = itemFromHint(
      { url: `${secondBase}/vid/avc1/0/0/640x360/second.mp4`, source: "player-response", kind: "file" },
      pageUrl,
    );
    const unrelatedHls = itemFromHint(
      { url: "https://video.twimg.com/amplify_video/8888888888888888888/pl/unrelated.m3u8", source: "player-response", kind: "hls" },
      pageUrl,
    );
    for (const media of [secondDirect, unrelatedHls]) {
      await gateway.deliverToService({
        msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(media) } },
        channel: Channel.FromInjectedToService,
      } as Envelope);
    }
    const after = service.panelSnapshot();
    const unrelatedRow = after.media.find((row) => row.type === "m3u8" && row.preview === undefined);
    expect(unrelatedRow).toBeDefined();
    service.stop();
  });
});
