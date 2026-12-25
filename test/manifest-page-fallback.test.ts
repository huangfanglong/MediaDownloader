import { describe, expect, it, vi } from "vitest";
import { DownloadWorker } from "../src/extension/download-worker.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import type { DownloadPlan } from "../src/core/types.js";
import type { FetchLike, FetchResponseLike } from "../src/transfer/fetch.js";
import { FakeChannelHub, flush } from "./helpers/service-harness.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";

function response(status: number, bytes?: Uint8Array): FetchResponseLike {
  let sent = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    body: bytes === undefined
      ? null
      : {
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

describe("manifest page-context fallback", () => {
  it("retries a rejected manifest fetch in the page frame and downloads the stream", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:manifest-fallback");
    const playlist = "#EXTM3U\n#EXTINF:2,\nseg.ts\n#EXT-X-ENDLIST\n";
    const fetched: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      fetched.push(url);
      if (url.endsWith(".m3u8")) return response(403);
      // A network failure must also fall back to the page context.
      throw new Error("Failed to fetch");
    };
    const hub = new FakeChannelHub();
    const worker = new DownloadWorker({
      channel: hub.endpoint("worker"),
      fetchImpl,
      openRoot: async () => createFakeOpfs().root,
    });
    worker.start();
    const pageFetches: string[] = [];
    const pageBytes: string[] = [];
    const client = new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: { ensureDocument: async () => undefined },
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 500,
      onFetchText: async ({ url }) => {
        pageFetches.push(url);
        return { text: playlist, url };
      },
      onFetchBytes: async ({ url }) => {
        pageBytes.push(url);
        return { base64: Buffer.from(new Uint8Array(1200).fill(3)).toString("base64") };
      },
    });
    const plan: DownloadPlan = {
      download_id: "download_manifest_fallback",
      headers: new Headers(),
      good_basename: "clip",
      subdir: "",
      save_as: false,
      will_use_jsfetch: false,
      strategy: "m3u8_audio_video_one_source",
      url: new URL("https://v4.tulipvid.net/media.m3u8"),
      carry_get_params: false,
      extension: "m2ts",
      muxer: "mp4",
      is_youtube: false,
      throttle: false,
      cache: "default",
    };
    const outcome = await client.download(plan);
    await flush();
    expect(fetched.some((url) => url.endsWith(".m3u8"))).toBe(true);
    expect(pageFetches).toEqual(["https://v4.tulipvid.net/media.m3u8"]);
    expect(pageBytes).toEqual(["https://v4.tulipvid.net/seg.ts"]);
    expect(outcome.output_extension).toBe("m2ts");
    client.dispose();
  });
});
