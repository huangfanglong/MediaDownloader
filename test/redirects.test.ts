/**
 * A direct file whose server redirects: every stop is checked before anything is sent to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem, TabMeta } from "../src/core/types.js";
import { itemFromHint } from "../src/extension/content-script.js";
import { DownloadWorker } from "../src/extension/download-worker.js";
import type { Envelope } from "../src/extension/gateways.js";
import { MediaDownloaderService } from "../src/extension/service-worker.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { encode } from "../src/protocol/serde.js";
import type { DnrRule } from "../src/transfer/fetch.js";
import { FakeChannelHub, createFakeGateway, doDownloadEnvelope } from "./helpers/service-harness.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";
import { reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:redirected");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const START = "https://site.test/play.mp4";
const FILE = "\0\0\0\u0018ftypisom".padEnd(3000, ".");

/** Download `START` from servers that redirect as `hops` says; anything else is a file. */
async function download(hops: Record<string, string>, options: { lateEvent?: boolean; hint?: Record<string, unknown> } = {}) {
  const requests: Array<{ url: string; redirect?: string; authorization: string | null }> = [];
  const gateway = createFakeGateway("https://site.test/watch", new Map());
  const hub = new FakeChannelHub();
  const opfs = createFakeOpfs();
  const worker = new DownloadWorker({
    channel: hub.endpoint("worker"),
    openRoot: async () => opfs.root,
    fetchImpl: async (url, init) => {
      requests.push({ url, redirect: init?.redirect, authorization: new Headers(init?.headers).get("x-api-key") });
      const target = hops[url];
      if (target === undefined) return reply(200, FILE);
      // The browser announces the redirect and fails the request, without contacting the target.
      const announce = (): void => gateway.triggerOwnRedirect(url, target);
      if (options.lateEvent) setTimeout(announce, 60);
      else announce();
      throw new TypeError("Failed to fetch");
    },
  });
  worker.start();
  const service = new MediaDownloaderService({
    gateway,
    fetchImpl: async () => reply(404),
    opfsRoot: async () => opfs.root,
    workerClient: new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: gateway.offscreen,
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 200,
    }),
  });
  await service.start();
  const hint = itemFromHint({ url: START, kind: "file", source: "media-element", ...options.hint } as never, "https://site.test/watch") as MediaItem;
  hint.sent_headers.set("x-api-key", "secret");
  await gateway.deliverToService({
    msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(hint) } },
    channel: Channel.FromInjectedToService,
  } as Envelope);
  const [item] = service.getEngine().mediaForTab(7).values();
  const meta = service.getSession().discovered.get(7)?.meta as TabMeta;
  await gateway.deliverToService(doDownloadEnvelope(item as MediaItem, meta));
  await vi.waitFor(() => expect(service.getSession().notifications.size).toBe(1), { timeout: 5_000 });
  service.stop();
  const [notice] = service.getSession().notifications.values();
  return { requests, notice, gateway };
}

describe("a redirected direct file", () => {
  it("is downloaded from the last stop, one checked request per stop", async () => {
    const middle = "https://login.test/check?to=7";
    const last = "https://cdn.example.com/files/7.mp4";
    const { requests, notice, gateway } = await download({ [START]: middle, [middle]: last });
    expect(notice?.type).toBe("download_success");
    expect(requests.map((request) => request.url)).toEqual([START, middle, last]);
    // No request may be forwarded by the browser on its own.
    expect(requests.every((request) => request.redirect === "error")).toBe(true);
    // Captured credentials belong to the site they were captured on.
    expect(requests.map((request) => request.authorization)).toEqual(["secret", null, null]);
    const origins = (gateway.dnrAdds as DnrRule[]).filter((rule) => /cdn/u.test(JSON.stringify(rule.condition)));
    expect(origins[0]?.action.requestHeaders).toContainEqual({ operation: "set", header: "sec-fetch-site", value: "cross-site" });
  });

  it.each([
    ["a router", "http://192.168.0.1/admin?reboot=1"],
    ["this computer", "http://127.0.0.1:8080/"],
    ["a file", "file:///C:/Users/me/secret.txt"],
  ])("never asks a private stop on the way: %s", async (_name, privateStop) => {
    const { requests, notice } = await download({
      [START]: "https://bait.test/next",
      "https://bait.test/next": privateStop,
      [privateStop]: "https://cdn.example.com/files/7.mp4",
    });
    expect(requests.map((request) => request.url)).toEqual([START, "https://bait.test/next"]);
    expect(notice).toMatchObject({ type: "download_error", details: expect.stringMatching(/refused by URL-safety gate/u) });
  });

  it("follows a relative target and an event that arrives after the failure", async () => {
    const { requests, notice } = await download({ [START]: "/files/7.mp4" }, { lateEvent: true });
    expect(requests.map((request) => request.url)).toEqual([START, "https://site.test/files/7.mp4"]);
    expect(notice?.type).toBe("download_success");
  });

  it("gives up on a loop", async () => {
    const { requests, notice } = await download({ [START]: "https://b.test/", "https://b.test/": START });
    expect(notice?.details).toBe("The server redirected too many times");
    expect(requests.length).toBeLessThanOrEqual(12);
  });

  it("does not mix up another extension's or a page's redirect with its own", async () => {
    const { Redirects } = await import("../src/extension/redirects.js");
    const { planFor } = await import("./helpers/worker-harness.js");
    const redirects = new Redirects("chrome-extension://fake");
    const seen = { url: START, redirectUrl: "https://elsewhere.test/" };
    redirects.note({ ...seen, tabId: -1, initiator: "chrome-extension://other" });
    redirects.note({ ...seen, tabId: 7, initiator: "https://site.test" });
    const plan = planFor(START, { strategy: "http_audio_video_one_source" });
    expect(await redirects.after(plan)).toEqual({ kind: "none" });
  });
});
