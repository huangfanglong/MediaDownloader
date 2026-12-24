/**
 * Requests whose server redirects them: every stop is checked before anything is sent to it, and
 * what the browser reports about one request is never used for another.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadPlan } from "../src/core/types.js";
import { DownloadWorker } from "../src/extension/download-worker.js";
import { MediaDownloaderService } from "../src/extension/service-worker.js";
import { Redirects } from "../src/extension/redirects.js";
import type { Envelope } from "../src/extension/gateways.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import { WorkerRelay } from "../src/extension/worker-relay.js";
import { Channel } from "../src/protocol/channels.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import type { DnrRule, FetchLike } from "../src/transfer/fetch.js";
import { newRequestMark, withMark } from "../src/transfer/request-mark.js";
import { FakeChannelHub, createFakeGateway } from "./helpers/service-harness.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";
import { fakeFfmpeg, makeWorker, planFor, reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:redirected");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const START = "https://site.test/play.mp4";
const MP4 = "\0\0\0\u0018ftypisom".padEnd(3000, ".");
const OWN = { tabId: -1, initiator: "chrome-extension://fake" };

describe("what is known about a failed request", () => {
  const redirects = (): Redirects => new Redirects("chrome-extension://fake");

  it("belongs to that request, not to another one for the same address", async () => {
    const known = redirects();
    const [first, second, third] = [newRequestMark(), newRequestMark(), newRequestMark()];
    known.note({ ...OWN, url: withMark(START, first), redirectUrl: "https://a.test/1" });
    known.note({ ...OWN, url: withMark(START, second), redirectUrl: "https://b.test/2" });
    known.note({ ...OWN, url: withMark(START, third) });
    expect(await known.next(second)).toEqual({ kind: "next", url: "https://b.test/2" });
    expect(await known.next(third)).toEqual({ kind: "none" });
    expect(await known.next(first)).toEqual({ kind: "next", url: "https://a.test/1" });
  });

  it("is waited for until it arrives, and not a moment longer", async () => {
    vi.useFakeTimers();
    const known = redirects();
    const step = async (redirectUrl: string | undefined, delay: number): Promise<[unknown, number]> => {
      const mark = newRequestMark();
      const asked = Date.now();
      const answer = known.next(mark).then((result) => [result, Date.now() - asked] as [unknown, number]);
      setTimeout(() => known.note({ ...OWN, url: withMark(START, mark), redirectUrl }), delay);
      await vi.runAllTimersAsync();
      return answer;
    };
    expect(await step("https://late.test/", 1_500)).toEqual([{ kind: "next", url: "https://late.test/" }, 1_500]);
    expect(await step(undefined, 10)).toEqual([{ kind: "none" }, 10]);
    // The browser says nothing about a request that it blocked before sending it.
    expect(await step("https://never.test/", 60_000)).toEqual([{ kind: "none" }, 2_000]);
  });

  it("is about the last try when the page gave up earlier ones", async () => {
    const known = redirects();
    const url = known.addressForPage(new URL(START));
    const page = { url, tabId: 7, initiator: "https://site.test" };
    known.note({ ...page, error: "net::ERR_ABORTED" });
    known.note({ ...page, redirectUrl: "https://a.test/1" });
    expect(await known.next(url.split("#")[1])).toEqual({ kind: "next", url: "https://a.test/1" });
  });

  it("comes from our own requests only", async () => {
    vi.useFakeTimers();
    const known = redirects();
    const mark = newRequestMark();
    const url = withMark(START, mark);
    known.note({ url, tabId: -1, initiator: "chrome-extension://other", redirectUrl: "https://x.test/" });
    known.note({ url, tabId: 7, initiator: "https://site.test", redirectUrl: "https://x.test/" });
    known.note({ ...OWN, url: START, redirectUrl: "https://x.test/" });
    const answer = known.next(mark);
    await vi.runAllTimersAsync();
    expect(await answer).toEqual({ kind: "none" });
    // An address handed to a page is expected back from that page.
    const address = known.addressForPage(new URL(START));
    known.note({ url: address, tabId: 7, initiator: "https://site.test", redirectUrl: `https://cdn.test/1#${address.split("#")[1]}` });
    expect(await known.next(address.split("#")[1])).toEqual({ kind: "next", url: "https://cdn.test/1" });
  });

  it.each([
    ["https://site.test/play", "http://192.168.0.1/admin", "refused"],
    ["https://site.test/play", "http://[::1]/", "refused"],
    ["https://site.test/play", "file:///C:/secret.txt", "refused"],
    ["http://192.168.0.5/play", "http://192.168.0.5/media/1.mp4", "next"],
    ["http://192.168.0.5/play", "http://192.168.0.1/admin", "refused"],
  ])("allows a private address only to the host itself: %s -> %s", async (from, to, kind) => {
    const known = redirects();
    const mark = newRequestMark();
    known.note({ ...OWN, url: withMark(from, mark), redirectUrl: to });
    expect((await known.next(mark)).kind).toBe(kind);
  });
});

/** A service and a worker whose servers redirect as `hops` says and otherwise answer with `files`. */
async function connect(hops: Record<string, string>, files: (url: string) => string | undefined = () => MP4) {
  const requests: Array<{ url: string; redirect?: string; apiKey: string | null; range: string | null }> = [];
  const gateway = createFakeGateway("https://site.test/watch", new Map());
  const hub = new FakeChannelHub();
  const opfs = createFakeOpfs();
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers);
    requests.push({ url, redirect: init?.redirect, apiKey: headers.get("x-api-key"), range: headers.get("range") });
    const target = hops[url];
    const body = target === undefined ? files(url) : undefined;
    if (body !== undefined) return { ...reply(200, body), url };
    if (target === undefined) return reply(404);
    // The browser reports where the request was sent, fails it, and contacts nobody else.
    const address = withMark(url, init?.mark ?? "");
    gateway.triggerRedirectOrError(address, target);
    gateway.triggerRedirectOrError(address);
    throw new TypeError("Failed to fetch");
  };
  const worker = new DownloadWorker({
    channel: hub.endpoint("worker"),
    fetchImpl,
    openRoot: async () => opfs.root,
    ffmpeg: fakeFfmpeg(),
  });
  worker.start();
  let service: MediaDownloaderService | undefined;
  const workerClient = new WorkerClient({
    channel: hub.endpoint("service"),
    offscreen: gateway.offscreen,
    offscreenUrl: "chrome-extension://fake/factory/factory.html",
    readyTimeoutMs: 200,
    onNextStop: ({ download_id, mark }) =>
      (service as unknown as { nextStop(id: string, mark: string): Promise<never> }).nextStop(download_id, mark),
  });
  service = new MediaDownloaderService({
    gateway,
    fetchImpl: async () => reply(404),
    opfsRoot: async () => opfs.root,
    workerClient,
  });
  await service.start();
  const media = { type: "http_playlist", hash: "h", initiator: new URL("https://site.test/watch") };
  const meta = { tab_id: 7, url: new URL("https://site.test/watch") };
  const run = (plan: DownloadPlan): Promise<{ tag: string; value?: unknown; error?: string }> =>
    (
      service as unknown as {
        executeDownloadAttempt(plan: DownloadPlan, media: unknown, meta: unknown, signal: AbortSignal): Promise<never>;
      }
    ).executeDownloadAttempt(plan, media, meta, new AbortController().signal);
  const written = (name: string): string =>
    new TextDecoder().decode(new Uint8Array((opfs.removed.get(name) ?? []).flatMap((chunk) => [...chunk])));
  return { gateway, requests, run, written, urls: () => requests.map((request) => request.url) };
}

const direct = (overrides: Partial<DownloadPlan> = {}): DownloadPlan =>
  planFor(START, { strategy: "http_audio_video_one_source", headers: new Headers({ "x-api-key": "secret" }), ...overrides });

describe("a redirected direct file", () => {
  it("is downloaded from the last stop, one checked request per stop", async () => {
    const [middle, last] = ["https://login.test/check?to=7", "https://cdn.example.com/files/7.mp4"];
    const app = await connect({ [START]: middle, [middle]: last });
    expect((await app.run(direct())).tag).toBe("Ok");
    expect(app.urls()).toEqual([START, middle, last]);
    // No request may be forwarded by the browser on its own.
    expect(app.requests.every((request) => request.redirect === "error")).toBe(true);
    // Captured credentials belong to the site they were captured on.
    expect(app.requests.map((request) => request.apiKey)).toEqual(["secret", null, null]);
    // The page's own headers go along, the way the browser would send them, and only for this run.
    const rules = app.gateway.dnrAdds as DnrRule[];
    const forCdn = rules.filter((rule) => JSON.stringify(rule.condition).includes("cdn"));
    expect(forCdn[0]?.action.requestHeaders).toContainEqual({ operation: "set", header: "sec-fetch-site", value: "cross-site" });
    expect([...app.gateway.dnrRemovals].sort()).toEqual(rules.map((rule) => rule.id).sort());
  });

  it("never asks a private stop on the way", async () => {
    const [middle, router] = ["https://bait.test/next", "http://192.168.0.1/admin?reboot=1"];
    const app = await connect({ [START]: middle, [middle]: router, [router]: "https://cdn.example.com/7.mp4" });
    expect(await app.run(direct())).toEqual({ tag: "Err", error: expect.stringContaining("Redirect to host 192.168.0.1 refused") });
    expect(app.urls()).toEqual([START, middle]);
    expect(app.gateway.tabMessages).toEqual([]);
  });

  it("gives up on a loop", async () => {
    const app = await connect({ [START]: "https://b.test/", "https://b.test/": START });
    expect(await app.run(direct())).toMatchObject({ error: expect.stringContaining("redirected too many times") });
    expect(app.requests.length).toBeLessThanOrEqual(12);
  });

  it("keeps two downloads of one address apart, and does not load the other track again", async () => {
    const audio = "https://site.test/audio.mp4";
    let turn = 0;
    const hops: Record<string, string> = {};
    // Every request for the shared audio address is sent somewhere else.
    Object.defineProperty(hops, audio, { enumerable: true, get: () => `https://cdn${(turn += 1)}.test/audio.mp4` });
    const app = await connect(hops);
    const plan = (id: string): DownloadPlan =>
      direct({
        download_id: id,
        url: new URL(`https://site.test/${id}.mp4`),
        url_audio: new URL(audio),
        strategy: "http_audio_video_two_sources_jsfetch",
        source_demuxer: "mp4",
      });
    const outcomes = await Promise.all([app.run(plan("one")), app.run(plan("two"))]);
    expect(outcomes.map((outcome) => outcome.tag)).toEqual(["Ok", "Ok"]);
    expect(app.urls().sort()).toEqual([
      audio, audio, "https://cdn1.test/audio.mp4", "https://cdn2.test/audio.mp4", "https://site.test/one.mp4", "https://site.test/two.mp4",
    ].sort());
  });
});

describe("a file the page has to stream", () => {
  /** The page answers the way its content script does; `hops` are the servers that redirect. */
  const relay = async (hops: Record<string, string>) => {
    const asked: string[] = [];
    const redirects = new Redirects("chrome-extension://fake");
    const { worker, hub, written } = makeWorker(async () => reply(404));
    worker.start();
    const client = new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: { ensureDocument: async () => undefined },
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 200,
    });
    const deps = { worker: client, fetchImpl: async () => reply(404), redirects, onProgress: () => undefined };
    const stream: WorkerRelay = new WorkerRelay({
      ...deps,
      runtime: {
        sendToTab: async (_tab, envelope) => {
          const { request_id, url } = envelope.msg.data as { request_id: string; url: string };
          const address = url.split("#")[0] ?? "";
          asked.push(address);
          const say = (name: string, data: object): boolean =>
            stream.accept({ msg: { name, data: { request_id, ...data } }, channel: Channel.FromInjectedToService } as Envelope, {
              tab: { id: 7 },
              frameId: 0,
            });
          if (hops[address] === undefined) {
            say(RELAY_MESSAGES.MediaStreamChunk, { data: btoa(MP4) });
            say(RELAY_MESSAGES.MediaStreamEnd, {});
          } else {
            redirects.note({ url, tabId: 7, initiator: "https://site.test", redirectUrl: hops[address] });
            say(RELAY_MESSAGES.MediaStreamError, { error: "TypeError: Failed to fetch", lost: true });
          }
        },
      },
    });
    const result = await stream.fetchInPage(direct(), 7, 0);
    client.dispose();
    return { result, asked, written };
  };

  it("is asked for stop by stop, and what is left of one relay does not end the next", async () => {
    const [middle, last] = ["https://edge.test/7.mp4", "https://store.test/7.mp4"];
    const { result, asked, written } = await relay({ [START]: middle, [middle]: last });
    expect(result.tag).toBe("Ok");
    expect(asked).toEqual([START, middle, last]);
    expect(new TextDecoder().decode(written()["d1.mp4"])).toBe(MP4);
  });

  it("is not asked for at a private address", async () => {
    const { result, asked } = await relay({ [START]: "http://192.168.0.1/admin" });
    expect(result).toEqual({ tag: "Err", error: "Redirect to host 192.168.0.1 refused by URL-safety gate" });
    expect(asked).toEqual([START]);
  });
});

describe("a redirected stream", () => {
  const playlist = "#EXTM3U\n#EXTINF:6,\ns0.ts\n#EXTINF:6,\ns1.ts\n#EXT-X-ENDLIST";
  const stream = (): DownloadPlan => planFor("https://site.test/live/index.m3u8");
  const files = (url: string): string | undefined => (url.endsWith(".m3u8") ? playlist : url.slice(-5).padEnd(600, "."));

  it("reads relative addresses from where the playlist came from in the end", async () => {
    const [index, segment] = ["https://edge.test/7/index.m3u8", "https://edge.test/7/s0.ts"];
    const app = await connect({ "https://site.test/live/index.m3u8": index, [segment]: "https://store.test/a.ts" }, files);
    expect((await app.run(stream())).tag).toBe("Ok");
    expect(app.urls().sort()).toEqual(
      ["https://site.test/live/index.m3u8", index, segment, "https://store.test/a.ts", "https://edge.test/7/s1.ts"].sort(),
    );
    expect(app.written("d1.m2ts")).toMatch(/^\/a\.ts\.+s1\.ts/u);
  });

  it.each([
    ["playlist", "https://site.test/live/index.m3u8"],
    ["segment", "https://site.test/live/s1.ts"],
  ])("is refused as a whole, without asking the page, when a %s leads into the private network", async (_name, address) => {
    const app = await connect({ [address]: "http://10.0.0.1/reboot" }, files);
    expect(await app.run(stream())).toEqual({ tag: "Err", error: "Redirect to host 10.0.0.1 refused by URL-safety gate" });
    expect(app.urls()).not.toContain("http://10.0.0.1/reboot");
    expect(app.gateway.tabMessages).toEqual([]);
  });
});
