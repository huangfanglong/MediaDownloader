import { describe, expect, it } from "vitest";
import { DownloadWorker } from "../src/extension/download-worker.js";
import type { BroadcastChannelLike } from "../src/extension/gateways.js";
import type { DownloadPlan } from "../src/core/types.js";
import type { FetchLike, FetchResponseLike } from "../src/transfer/fetch.js";
import { fetchBytes, withRetry } from "../src/transfer/index.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";

const channel = {
  postMessage: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  close: () => undefined,
} as unknown as BroadcastChannelLike;

const directPlan: DownloadPlan = {
  download_id: "download_fetch_safety",
  headers: new Headers(),
  good_basename: "clip",
  subdir: "",
  save_as: false,
  will_use_jsfetch: false,
  strategy: "http_audio_video_one_source",
  url: new URL("https://cdn.test/clip.mp4"),
  carry_get_params: false,
  extension: "mp4",
  muxer: "mp4",
  is_youtube: false,
  throttle: false,
  cache: "default",
};

function response(body?: Uint8Array): FetchResponseLike {
  let sent = false;
  return {
    status: body === undefined ? 404 : 200,
    ok: body !== undefined,
    body: body === undefined
      ? null
      : {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true };
              sent = true;
              return { done: false, value: body };
            },
            cancel: async () => undefined,
          }),
        },
  };
}

describe("transfer fetch safety", () => {
  it("turns a mid-body read failure into a retryable error", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      const attempt = calls;
      const chunks = attempt === 1 ? [new Uint8Array([1, 2])] : [new Uint8Array([3, 4, 5])];
      let index = 0;
      return {
        status: 200,
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              const next = chunks[index++];
              if (attempt === 1 && index > chunks.length) throw new TypeError("connection reset");
              if (next === undefined) return { done: true };
              return { done: false, value: next };
            },
            cancel: async () => undefined,
          }),
        },
      };
    };
    const result = await withRetry(
      () => fetchBytes(fetchImpl, "https://cdn.test/clip.mp4"),
      { maxAttempts: 2 },
    );
    expect(result.tag).toBe("Ok");
    expect(calls).toBe(2);
    if (result.tag === "Ok") expect([...result.value.bytes]).toEqual([3, 4, 5]);
  });

  it("refuses redirects on manifest and segment requests", async () => {
    const redirects: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      redirects.push(init?.redirect);
      if (url.endsWith(".m3u8")) {
        return response(new TextEncoder().encode("#EXTM3U\n#EXTINF:2,\nseg.ts\n"));
      }
      return response(new Uint8Array(1200).fill(1));
    };
    const worker = new DownloadWorker({
      channel,
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
    });
    await worker.runPlan({
      ...directPlan,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://cdn.test/media.m3u8"),
    });
    expect(redirects.length).toBeGreaterThanOrEqual(2);
    expect(redirects.every((redirect) => redirect === "error")).toBe(true);
  });

  it("refuses redirects on direct progressive fetches", async () => {
    const redirects: Array<string | undefined> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      redirects.push(init?.redirect);
      return response(new Uint8Array(1200).fill(1));
    };
    const worker = new DownloadWorker({
      channel,
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
    });
    await worker.runPlan(directPlan);
    expect(redirects.length).toBeGreaterThan(0);
    expect(redirects.every((redirect) => redirect === "error")).toBe(true);
  });

  it("does not send captured credentials to a different origin", async () => {
    const seen: Headers[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      seen.push(new Headers(init?.headers));
      return response(new Uint8Array(1200).fill(1));
    };
    const worker = new DownloadWorker({
      channel,
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
    });
    const result = await worker.runPlan({
      ...directPlan,
      headers_origin: "https://origin.test",
      headers: new Headers({ Authorization: "Bearer secret", "X-Custom": "value" }),
      url: new URL("https://cdn.other/clip.mp4"),
    });
    expect(result.tag).toBe("Ok");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((headers) => headers.get("authorization") === null)).toBe(true);
    expect(seen.every((headers) => headers.get("x-custom") === null)).toBe(true);
  });
});
