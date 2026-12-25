/**
 * Some servers only send a file to their own page. The download then depends on that page, so it has to
 * notice when the page is gone - and must not mistake a slow or waiting page for one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Result } from "../src/core/option.js";
import type { DownloadProgress, TransferOutcome } from "../src/core/types.js";
import { installContentBridge } from "../src/extension/content-script.js";
import type { Envelope } from "../src/extension/gateways.js";
import type { WorkerClient } from "../src/extension/worker-client.js";
import { WorkerRelay } from "../src/extension/worker-relay.js";
import { Channel } from "../src/protocol/channels.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { planFor } from "./helpers/worker-harness.js";

const MINUTE = 60_000;
const TAB = 7;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A relay that has asked a page for a file, and both ends of it. */
async function askPage() {
  let finish: (outcome: TransferOutcome) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  let closePage: (error: Error) => void = () => undefined;
  let requestId = "";
  const calls: string[] = [];
  const progress: DownloadProgress[] = [];
  const relay = new WorkerRelay({
    runtime: {
      sendToTab: (_tabId, envelope) => {
        requestId = (envelope.msg.data as { request_id: string }).request_id;
        // The browser answers when the page has finished, or fails when the page goes away.
        return new Promise((_, reject) => (closePage = reject));
      },
    },
    worker: {
      streamDownload: () =>
        new Promise<TransferOutcome>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
      sendRelayChunk: () => calls.push("chunk"),
      endRelay: () => calls.push("end"),
      abortRelay: () => {
        calls.push("abort");
        fail(new Error("aborted"));
      },
      cancel: () => fail(new Error("download cancelled")),
    } as unknown as WorkerClient,
    fetchImpl: async () => ({ status: 500, ok: false, body: null }),
    redirects: { addressForPage: (url) => url.href, next: async () => ({ kind: "none" }) },
    onProgress: (_id, report) => progress.push(report),
  });
  let result: Result<TransferOutcome, string> | undefined;
  void relay
    .fetchInPage(planFor("https://cdn.test/film.mp4", { strategy: "http_audio_video_one_source" }), TAB, 0)
    .then((outcome) => (result = outcome));
  await vi.advanceTimersByTimeAsync(0);
  const tell = (name: string, data: object = {}): boolean =>
    relay.accept(
      { msg: { name, data: { request_id: requestId, ...data } }, channel: Channel.FromInjectedToService } as Envelope,
      { tab: { id: TAB }, frameId: 0 },
    );
  return { tell, calls, progress, finish: () => finish({}), closePage: () => closePage(new Error("closed")), result: () => result };
}

describe("a page that fetches a file for a download", () => {
  it("ends the download at once when it is closed, and says why", async () => {
    const page = await askPage();
    expect(page.tell(RELAY_MESSAGES.MediaStreamChunk, { data: btoa("x") })).toBe(true);
    page.closePage();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.result()).toEqual({ tag: "Err", error: "The page has to stay open for this download" });
    expect(page.calls).toEqual(["chunk", "abort"]);
    expect(page.tell(RELAY_MESSAGES.MediaStreamChunk, { data: btoa("x") })).toBe(false);
  });

  it("may be closed once it has handed over everything", async () => {
    const page = await askPage();
    page.tell(RELAY_MESSAGES.MediaStreamChunk, { data: btoa("x") });
    page.tell(RELAY_MESSAGES.MediaStreamEnd, { total: 1 });
    page.closePage();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.result()).toBeUndefined();
    page.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.result()).toEqual({ tag: "Ok", value: {} });
  });

  it("may take hours, as long as something arrives or it says what it waits for", async () => {
    const page = await askPage();
    for (let elapsed = 0; elapsed < 180; elapsed += 20) {
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      const isChunk = elapsed % 40 === 0;
      page.tell(
        isChunk ? RELAY_MESSAGES.MediaStreamChunk : RELAY_MESSAGES.MediaStreamWaiting,
        isChunk ? { data: btoa("x") } : { reason: "no_connection" },
      );
    }
    expect(page.result()).toBeUndefined();
    expect(page.progress).toContainEqual({ status: "downloading", waiting: "no_connection" });
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    expect(page.result()).toEqual({ tag: "Err", error: "The page stopped sending the file" });
  });

  it("passes on what went wrong there", async () => {
    const page = await askPage();
    page.tell(RELAY_MESSAGES.MediaStreamError, { error: "Error: HTTP 403" });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.result()).toEqual({ tag: "Err", error: "HTTP 403" });
  });

  it("does not take part in anything it was not asked for", async () => {
    const page = await askPage();
    expect(page.tell(RELAY_MESSAGES.MediaStreamWaiting, { reason: "bored" })).toBe(false);
    expect(page.progress).toEqual([]);
  });

  it("keeps the question open until it is done, which is how the browser can tell that it is gone", async () => {
    let listener: (message: unknown, sender: unknown, respond: (answer: unknown) => void) => boolean | void = () => undefined;
    let answerFetch: (response: Response) => void = () => undefined;
    vi.stubGlobal("location", { href: "https://site.test/watch" });
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => (answerFetch = resolve)));
    const channel = { addEventListener: () => undefined, removeEventListener: () => undefined, postMessage: () => undefined };
    const dispose = installContentBridge(
      {
        id: "extension",
        sendMessage: async () => ({ accepted: true }),
        onMessage: { addListener: (added: typeof listener) => (listener = added), removeListener: () => undefined },
      } as never,
      "https://site.test/watch",
      channel as never,
    );
    const respond = vi.fn();
    const request = {
      msg: { name: RELAY_MESSAGES.MediaStreamRequest, data: { request_id: "r", url: "https://cdn.test/film.mp4" } },
      channel: Channel.FromServiceToInjected,
    };
    expect(listener(request, undefined, respond)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(respond).not.toHaveBeenCalled();
    answerFetch(new Response("film", { status: 200, headers: { "content-length": "4" } }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(respond).toHaveBeenCalledTimes(1);
    dispose();
    vi.unstubAllGlobals();
  });
});
