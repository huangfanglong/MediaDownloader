import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadWorker } from "../src/extension/download-worker.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import type { DownloadPlan } from "../src/core/types.js";
import type { FetchLike, FetchResponseLike } from "../src/transfer/fetch.js";
import { FakeChannelHub, flush } from "./helpers/service-harness.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";
import { makeWorker, planFor, reply } from "./helpers/worker-harness.js";
import { Channel } from "../src/protocol/channels.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";

function bytesResponse(bytes: Uint8Array): FetchResponseLike {
  let sent = false;
  return {
    status: 200,
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          return { done: false, value: bytes };
        },
        cancel: async () => undefined,
      }),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HLS segment rate limits", () => {
  it("retries a rejected segment as an authorization failure, not a rate limit", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:authorization-failure");
    const playlist = "#EXTM3U\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n#EXT-X-ENDLIST\n";
    let seg1Calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith(".m3u8")) {
        return bytesResponse(new TextEncoder().encode(playlist));
      }
      if (url.endsWith("seg1.ts")) {
        seg1Calls += 1;
        if (seg1Calls === 1) return { status: 403, ok: false, body: null };
      }
      return bytesResponse(new Uint8Array(1200).fill(7));
    };
    const hub = new FakeChannelHub();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
      rateLimitBaseDelayMs: 1,
    });
    worker.start();
    const client = new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: { ensureDocument: async () => undefined },
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 500,
    });
    const plan: DownloadPlan = {
      download_id: "download_authorization_failure",
      headers: new Headers(),
      good_basename: "clip",
      subdir: "",
      save_as: false,
      will_use_jsfetch: false,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://cdn.test/playlist.m3u8"),
      carry_get_params: false,
      extension: "m2ts",
      muxer: "mp4",
      is_youtube: false,
      throttle: false,
      cache: "default",
    };
    const outcome = await client.download(plan);
    await flush();
    expect(outcome.output_extension).toBe("m2ts");
    // One rejected attempt, then the normal segment retry. Treating 403 as a rate limit would add
    // another fetch after a cooldown.
    expect(seg1Calls).toBe(2);
    client.dispose();
  });

  it("keeps retrying 403s that arrive during a rate-limit episode", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rate-limit-403");
    const playlist = "#EXTM3U\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n#EXT-X-ENDLIST\n";
    let seg1Calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith(".m3u8")) {
        return bytesResponse(new TextEncoder().encode(playlist));
      }
      if (url.endsWith("seg1.ts")) {
        seg1Calls += 1;
        if (seg1Calls === 1) return { status: 429, ok: false, body: null };
        if (seg1Calls <= 6) return { status: 403, ok: false, body: null };
      }
      return bytesResponse(new Uint8Array(1200).fill(7));
    };
    const hub = new FakeChannelHub();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
      rateLimitBaseDelayMs: 1,
    });
    worker.start();
    const client = new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: { ensureDocument: async () => undefined },
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 500,
    });
    const plan: DownloadPlan = {
      download_id: "download_rate_limit_403",
      headers: new Headers(),
      good_basename: "clip",
      subdir: "",
      save_as: false,
      will_use_jsfetch: false,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://cdn.test/playlist.m3u8"),
      carry_get_params: false,
      extension: "m2ts",
      muxer: "mp4",
      is_youtube: false,
      throttle: false,
      cache: "default",
    };
    const outcome = await client.download(plan);
    await flush();
    expect(outcome.output_extension).toBe("m2ts");
    expect(seg1Calls).toBe(7);
    client.dispose();
  });

  it("waits and retries a rate-limited segment instead of skipping it", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rate-limit");
    const playlist = "#EXTM3U\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n#EXT-X-ENDLIST\n";
    let seg1Calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith(".m3u8")) {
        return bytesResponse(new TextEncoder().encode(playlist));
      }
      if (url.endsWith("seg1.ts")) {
        seg1Calls += 1;
        if (seg1Calls === 1) {
          return {
            status: 429,
            ok: false,
            headers: { get: (name: string) => (name.toLowerCase() === "retry-after" ? "0" : null) },
            body: null,
          };
        }
      }
      return bytesResponse(new Uint8Array(1200).fill(7));
    };
    const worker = new DownloadWorker({
      channel: new FakeChannelHub().endpoint("worker"),
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
      rateLimitBaseDelayMs: 1,
    });
    const plan: DownloadPlan = {
      download_id: "download_rate_limit",
      headers: new Headers(),
      good_basename: "clip",
      subdir: "",
      save_as: false,
      will_use_jsfetch: false,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://cdn.test/playlist.m3u8"),
      carry_get_params: false,
      extension: "m2ts",
      muxer: "mp4",
      is_youtube: false,
      throttle: false,
      cache: "default",
    };
    const outcome = await worker.runPlan(plan);
    await flush();
    expect(outcome.tag).toBe("Ok");
    expect(seg1Calls).toBe(2);
  });

  it("raises concurrency again after the rate limit clears", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:rate-limit-ramp");
    const segments = Array.from({ length: 20 }, (_, index) => `seg${index + 1}.ts`);
    const playlist =
      "#EXTM3U\n" + segments.map((name) => `#EXTINF:2,\n${name}\n`).join("") + "#EXT-X-ENDLIST\n";
    let active = 0;
    let maxActiveAfterLimit = 0;
    let rateLimited = false;
    let seg1Calls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith(".m3u8")) {
        return bytesResponse(new TextEncoder().encode(playlist));
      }
      active += 1;
      if (rateLimited) maxActiveAfterLimit = Math.max(maxActiveAfterLimit, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (url.endsWith("seg1.ts")) {
          seg1Calls += 1;
          if (seg1Calls === 1) {
            rateLimited = true;
            return { status: 429, ok: false, body: null };
          }
        }
        return bytesResponse(new Uint8Array(1200).fill(7));
      } finally {
        active -= 1;
      }
    };
    const worker = new DownloadWorker({
      channel: new FakeChannelHub().endpoint("worker"),
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
      rateLimitBaseDelayMs: 1,
    });
    const plan: DownloadPlan = {
      download_id: "download_rate_limit_ramp",
      headers: new Headers(),
      good_basename: "clip",
      subdir: "",
      save_as: false,
      will_use_jsfetch: false,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://cdn.test/playlist.m3u8"),
      carry_get_params: false,
      extension: "m2ts",
      muxer: "mp4",
      is_youtube: false,
      throttle: false,
      cache: "default",
    };
    const outcome = await worker.runPlan(plan);
    await flush();
    expect(outcome.tag).toBe("Ok");
    expect(maxActiveAfterLimit).toBe(4);
  });
});

describe("rate limits that do not go away", () => {
  const playlist = (count: number): string =>
    ["#EXTM3U", ...Array.from({ length: count }, (_, index) => `#EXTINF:2,\ns${index}.ts`), "#EXT-X-ENDLIST"].join("\n");
  /** Serve a playlist and count its segment requests; `answer` returns a status or undefined for 200. */
  const host = (count: number, answer: (url: string) => number | undefined | Promise<number | undefined>) => {
    const state = { requests: 0 };
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith(".m3u8")) return reply(200, playlist(count));
      state.requests += 1;
      const status = await answer(url);
      return status === undefined ? reply(200, new Uint8Array(1200)) : reply(status);
    };
    return { state, fetchImpl };
  };
  const plan = planFor("https://cdn.test/v.m3u8", { extension: "m2ts" });

  beforeEach(() => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:limited");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("stop the download with a clear message instead of asking for half an hour", async () => {
    const { state, fetchImpl } = host(100, (url) => (/s[0-9]\.ts/u.test(url) ? undefined : 429));
    const { worker } = makeWorker(fetchImpl, { rateLimitBaseDelayMs: 1 });
    expect(await worker.runPlan(plan)).toEqual({
      tag: "Err",
      error: "Server rate limit reached (HTTP 429); try again later",
    });
    expect(state.requests).toBeLessThan(40);
  });

  it("still allow a download from a host that serves one request at a time", async () => {
    let active = 0;
    const { fetchImpl } = host(60, async () => {
      if (active > 0) return 429;
      active += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return undefined;
    });
    const { worker } = makeWorker(fetchImpl, { rateLimitBaseDelayMs: 1 });
    const outcome = await worker.runPlan(plan);
    expect(outcome.tag).toBe("Ok");
    expect(outcome.tag === "Ok" && outcome.value.incomplete).toBeUndefined();
  });

  it("do not turn one forbidden segment into an endless retry", async () => {
    let limited = false;
    const { state, fetchImpl } = host(60, (url) => {
      if (url.endsWith("/s7.ts")) return 403;
      if (limited) return undefined;
      limited = true;
      return 429;
    });
    const { worker, hub } = makeWorker(fetchImpl, { rateLimitBaseDelayMs: 1 });
    worker.start();
    // The page is asked for the segment as well, and is refused, too.
    const service = hub.endpoint("service");
    service.addEventListener("message", ({ data }) => {
      const { msg } = data as { msg: { name: string; data: { request_id: string } } };
      if (msg.name !== RELAY_MESSAGES.WorkerFetchBytesRequest) return;
      service.postMessage({
        channel: Channel.FromServiceToWorker,
        msg: { name: RELAY_MESSAGES.WorkerFetchBytesResult, data: { request_id: msg.data.request_id, ok: false } },
      });
    });
    expect(await worker.runPlan(plan)).toMatchObject({
      tag: "Ok",
      value: { incomplete: [{ kind: "missing_segments", missing: 1, total: 60 }] },
    });
    expect(state.requests).toBeLessThan(90);
  });
});
