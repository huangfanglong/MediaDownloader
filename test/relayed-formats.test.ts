/**
 * Some servers give a file only to their own page, and YouTube gives some only to the service. Such a
 * file used to be saved the way it came; with a chosen format the download failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadPlan } from "../src/core/types.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import type { FetchLike } from "../src/transfer/fetch.js";
import { connectApp } from "./helpers/connected-app.js";
import { patterned } from "./helpers/fake-host.js";
import { createFakeGateway, flush } from "./helpers/service-harness.js";
import { createRangedFetch } from "./helpers/transfer-fakes.js";
import { fakeFfmpeg, makeWorker, planFor, reply } from "./helpers/worker-harness.js";

const FILM = "https://cdn.test/film.mp4";
const startingWith = (head: string, size: number): Uint8Array => {
  const file = patterned(size);
  file.set(Buffer.from(head, "latin1"));
  return file;
};
/** Three parts of two megabytes at most. */
const MP4 = startingWith("\0\0\0\x18ftypmp42", 5_000_000);
const WEBM = startingWith("\x1a\x45\xdf\xa3\x42\x82\x84webm", 5_000_000);

beforeEach(() => {
  for (const method of ["warn", "info"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The servers answer the page with parts of `file`. Returns what the page has asked for. */
function giveToPage(file: Uint8Array): string[] {
  const ranges: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get("range") ?? "";
    ranges.push(range);
    const [from = 0, to = 0] = range.replace("bytes=", "").split("-").map(Number);
    const part = file.slice(from, to + 1);
    const contentRange = `bytes ${from}-${from + part.length - 1}/${file.length}`;
    return new Response(part, { status: 206, headers: { "content-range": contentRange } });
  });
  return ranges;
}

const refuse: FetchLike = async () => reply(403);

describe("a file that only its page may fetch", () => {
  it.each([
    ["as it is", MP4, undefined, "mp4", undefined],
    ["as the WebM it is, whatever the server calls it", WEBM, undefined, "webm", undefined],
    ["as MP4, which it is already", MP4, "mp4", "mp4", undefined],
    ["as MKV", MP4, "mkv", "mkv", "mp4"],
    ["as MP3", MP4, "mp3", "mp3", "mp4"],
    ["as MP4 when it is a WebM by another name", WEBM, "mp4", "mp4", "webm"],
  ])("can be saved %s", async (_name, file, format, saved, converted) => {
    const ffmpeg = fakeFfmpeg({ duration: 60 });
    const app = await connectApp(refuse, ffmpeg);
    app.fetchInPage();
    const ranges = giveToPage(file);
    await app.request(FILM, { type: "video/mp4" });

    const notice = await app.download(format === undefined ? {} : { output_format: format });

    expect(notice).toMatchObject({ type: "download_success" });
    expect(app.gateway.downloadRequestsLog.map(({ filename }) => filename?.split(".").at(-1))).toEqual([saved]);
    expect(ranges).toHaveLength(3);
    const sources = ffmpeg.jobs.map(({ inputs }) => inputs[0] as { name: string; file: File });
    expect(sources.map(({ name }) => name.split(".").at(-1))).toEqual(converted === undefined ? [] : [converted]);
    for (const source of sources) {
      expect(Buffer.from(await source.file.arrayBuffer()).equals(Buffer.from(file))).toBe(true);
    }
    expect(app.leftovers()).toEqual([]);
  });

  it("says why it cannot be converted, and is not fetched again for that", async () => {
    const app = await connectApp(refuse, fakeFfmpeg({ duration: 3_600, fail: () => true }));
    app.fetchInPage();
    const ranges = giveToPage(WEBM);
    await app.request(FILM, { type: "video/mp4" });
    const notice = await app.download({ output_format: "mp4" });
    expect(notice).toMatchObject({ type: "download_error" });
    expect(notice?.details).toContain("This WEBM file cannot be repackaged as MP4");
    expect(ranges).toHaveLength(3);
    expect(app.leftovers()).toEqual([]);
  });
});

describe("a YouTube file that the service fetches in parts", () => {
  const start = async (ffmpeg = fakeFfmpeg()) => {
    const parts = createRangedFetch(MP4);
    const requests: string[] = [];
    const app = await connectApp(async (url, init) => {
      requests.push(url);
      return parts(url, init);
    }, ffmpeg);
    const url = `https://r1.googlevideo.com/videoplayback?itag=18&mime=video%2Fmp4&clen=${MP4.length}`;
    await app.hint({ url, kind: "file" }, "https://www.youtube.com/watch?v=abc");
    requests.length = 0;
    const pageRequests = (): number =>
      app.gateway.tabMessages.filter(({ msg }) => msg.name === RELAY_MESSAGES.MediaStreamRequest).length;
    return { app, requests, pageRequests };
  };

  it("can be saved in another format", async () => {
    const ffmpeg = fakeFfmpeg();
    const { app, requests } = await start(ffmpeg);
    expect(await app.download({ output_format: "mp3" })).toMatchObject({ type: "download_success" });
    expect(app.gateway.downloadRequestsLog[0]?.filename).toMatch(/\.mp3$/u);
    expect(requests).toHaveLength(3);
    expect(ffmpeg.jobs).toHaveLength(1);
    expect(app.leftovers()).toEqual([]);
  });

  it("is not fetched to its end for a format it cannot have", async () => {
    const { app, requests } = await start();
    const notice = await app.download({ output_format: "webm" });
    expect(notice?.details).toContain("WebM output needs a WebM source");
    expect(requests.length).toBeLessThan(2);
  });

  it("is not fetched once more by the page when it could not be converted", async () => {
    const { app, requests, pageRequests } = await start(fakeFfmpeg({ fail: () => true }));
    expect(await app.download({ output_format: "mkv" })).toMatchObject({ type: "download_error" });
    expect(requests).toHaveLength(3);
    expect(pageRequests()).toBe(0);
  });
});

describe("the conversion of a relayed file", () => {
  /** A conversion that goes on until it is stopped. */
  const endless = () => fakeFfmpeg({ run: () => new Promise(() => undefined) });
  const plan = (id: string, format?: "mkv"): DownloadPlan =>
    planFor(FILM, {
      download_id: id,
      strategy: "http_audio_video_one_source",
      source_demuxer: "mp4",
      ...(format === undefined ? {} : { output_format: format, extension: format, muxer: format }),
    });
  const connect = (ffmpeg: ReturnType<typeof fakeFfmpeg>) => {
    const { worker, hub, opfs } = makeWorker(refuse, { ffmpeg });
    const { offscreen } = createFakeGateway("https://site.test/watch", new Map());
    const client = new WorkerClient({ channel: hub.endpoint("service"), offscreen, offscreenUrl: "factory.html" });
    worker.start();
    const relay = async (relayed: DownloadPlan) => {
      const { completion } = await client.openStreamDownload(relayed);
      client.sendRelayChunk(relayed.download_id, MP4, MP4.length);
      client.endRelay(relayed.download_id);
      return completion.catch((error: unknown) => error);
    };
    const settle = async (): Promise<void> => {
      for (let turn = 0; turn < 10; turn += 1) await flush();
    };
    return { client, relay, settle, staged: () => [...opfs.files.keys()] };
  };

  it("does not keep other files from arriving", async () => {
    const ffmpeg = endless();
    const { relay, settle, staged } = connect(ffmpeg);
    void relay(plan("slow", "mkv"));
    await settle();
    expect(ffmpeg.jobs).toHaveLength(1);
    expect(await relay(plan("quick"))).toMatchObject({ download_id: "quick", output_extension: "mp4" });
    expect(staged()).toEqual(["slow.mp4", "quick.mp4"]);
  });

  it.each([
    ["the user cancels it", (client: WorkerClient) => client.abort("slow"), "user_abort"],
    ["the service gives it up", (client: WorkerClient) => client.abortRelay("slow"), "aborted"],
  ])("ends when %s, and leaves nothing behind", async (_name, stop, reason) => {
    const { client, relay, settle, staged } = connect(endless());
    const result = relay(plan("slow", "mkv"));
    await settle();
    stop(client);
    expect(await result).toBe(reason);
    await settle();
    expect(staged()).toEqual([]);
  });

  it("does not even begin when the file was cancelled while its last bytes were written", async () => {
    const ffmpeg = endless();
    const { client, relay, settle, staged } = connect(ffmpeg);
    const { completion } = await client.openStreamDownload(plan("slow", "mkv"));
    client.sendRelayChunk("slow", MP4, MP4.length);
    client.endRelay("slow");
    client.abort("slow");
    await expect(completion).rejects.toBe("user_abort");
    await settle();
    expect(ffmpeg.jobs).toEqual([]);
    expect(staged()).toEqual([]);
    expect(await relay(plan("next"))).toMatchObject({ download_id: "next" });
  });
});
