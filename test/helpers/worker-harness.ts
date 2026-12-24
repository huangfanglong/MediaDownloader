import { DownloadWorker, type DownloadWorkerDeps } from "../../src/extension/download-worker.js";
import type { DownloadPlan } from "../../src/core/types.js";
import type { FetchLike, FetchResponseLike } from "../../src/transfer/fetch.js";
import type { FfmpegJob, FfmpegRunnerLike, MediaFacts } from "../../src/transfer/ffmpeg.js";
import { FakeChannelHub } from "./service-harness.js";
import { createFakeOpfs } from "./transfer-fakes.js";

/** A complete response body with optional headers. */
export function reply(
  status: number,
  body?: Uint8Array | string,
  options: { headers?: Record<string, string> } = {},
): FetchResponseLike {
  const data = typeof body === "string" ? new TextEncoder().encode(body) : body;
  let sent = false;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => options.headers?.[name.toLowerCase()] ?? null },
    body:
      data === undefined
        ? null
        : {
            getReader: () => ({
              read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: data })),
              cancel: async () => undefined,
            }),
          },
  };
}

export const planFor = (url: string, overrides: Partial<DownloadPlan> = {}): DownloadPlan => ({
  download_id: "d1",
  headers: new Headers(),
  good_basename: "clip",
  subdir: "",
  save_as: false,
  will_use_jsfetch: false,
  strategy: "m3u8_audio_video_one_source",
  url: new URL(url),
  carry_get_params: false,
  extension: "mp4",
  muxer: "mp4",
  is_youtube: false,
  throttle: false,
  cache: "default",
  ...overrides,
});

/** A worker with in-memory staging. `written()` is the content of every staged file. */
export function makeWorker(fetchImpl: FetchLike, deps: Partial<DownloadWorkerDeps> = {}) {
  const opfs = createFakeOpfs();
  const hub = new FakeChannelHub();
  const worker = new DownloadWorker({
    channel: hub.endpoint("worker"),
    fetchImpl,
    openRoot: async () => opfs.root,
    ...deps,
  });
  const written = (): Record<string, Uint8Array> =>
    Object.fromEntries(
      [...opfs.files].map(([name, chunks]) => [name, new Uint8Array(chunks.flatMap((chunk) => [...chunk]))]),
    );
  return { worker, hub, opfs, written };
}

/** FFmpeg stand-in that records its jobs and writes a small output. */
export function fakeFfmpeg(
  options: {
    duration?: number;
    /** What the file has besides video and audio; undefined makes it unreadable to `inspect`. */
    extras?: Partial<Pick<MediaFacts, "subtitles" | "attachments">> | undefined;
    fail?: (job: FfmpegJob) => boolean;
    run?: (job: FfmpegJob) => Promise<void>;
  } = {},
): FfmpegRunnerLike & { jobs: FfmpegJob[] } {
  const jobs: FfmpegJob[] = [];
  return {
    jobs,
    run: async () => new Uint8Array(2000),
    inspect: async () =>
      "extras" in options && options.extras === undefined
        ? undefined
        : { duration: options.duration, subtitles: false, attachments: false, ...options.extras },
    runToStaging: async (job, target) => {
      jobs.push(job);
      await options.run?.(job);
      if (options.fail?.(job)) throw new Error("ffmpeg exited with 1");
      const directory = (await target.root.getDirectoryHandle(target.directory)) as unknown as {
        getFileHandleWithSyncAccess(name: string): Promise<{ handle: { write(data: Uint8Array): Promise<unknown> } }>;
      };
      const { handle } = await directory.getFileHandleWithSyncAccess(target.filename);
      await handle.write(new Uint8Array(2000).fill(9));
    },
  };
}
