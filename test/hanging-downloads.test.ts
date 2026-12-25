/**
 * Downloads from servers that stop answering for a while.
 *
 * Reported as: fast at first, then slower and slower, then nothing for minutes. Every request the
 * server left hanging took one of the four lanes, and nothing ended it but the server itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadPlan, DownloadProgress, TransferOutcome } from "../src/core/types.js";
import type { Result } from "../src/core/option.js";
import { handleMediaStreamRequest } from "../src/extension/content-script.js";
import type { DownloadWorkerDeps } from "../src/extension/download-worker.js";
import type { WorkerClient } from "../src/extension/worker-client.js";
import { WorkerRelay } from "../src/extension/worker-relay.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import type { FetchLike } from "../src/transfer/fetch.js";
import { fakeHost, patterned, type Delivery, type HostRequest } from "./helpers/fake-host.js";
import { fakeFfmpeg, makeWorker, planFor, reply } from "./helpers/worker-harness.js";

const MINUTE = 60_000;
const SEGMENT_BYTES = 1_200;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const segment = (index: number): Uint8Array => new Uint8Array(SEGMENT_BYTES).fill(index % 251);

/** A stream of `count` segments, 200 ms each; `trouble` changes the answer to single requests. */
function streamHost(count: number, trouble: (index: number, request: HostRequest) => Delivery | undefined) {
  const playlist = [
    "#EXTM3U",
    ...Array.from({ length: count }, (_, index) => `#EXTINF:4,\n${index}.ts`),
    "#EXT-X-ENDLIST",
  ].join("\n");
  return fakeHost((request) => {
    const index = Number(/\/(\d+)\.ts$/u.exec(request.url)?.[1] ?? Number.NaN);
    if (Number.isNaN(index)) return { body: new TextEncoder().encode(playlist) };
    return { body: segment(index), takeMs: 200, ...trouble(index, request) };
  });
}

/**
 * Run a plan in simulated time. The page is asked for blocked segments and playlists, too, and has
 * `page` or `pageText` for them.
 */
async function download(
  fetchImpl: FetchLike,
  plan: DownloadPlan = planFor("https://cdn.test/v.m3u8", { extension: "m2ts" }),
  page?: Uint8Array | (() => Uint8Array | "closed" | undefined),
  pageText?: string,
  { minutes = 30, ...deps }: Partial<DownloadWorkerDeps> & { minutes?: number } = {},
) {
  const { worker, hub, written } = makeWorker(fetchImpl, deps);
  const reports: DownloadProgress[] = [];
  let askedPage = 0;
  const service = hub.endpoint("service");
  service.addEventListener("message", ({ data }) => {
    const { msg } = data as { msg: { name: string; data: { request_id: string; progress: DownloadProgress } } };
    if (msg.name === MSG.worker.DownloadProgress) reports.push(msg.data.progress);
    // None of the failures in here is a redirect.
    if (msg.name === RELAY_MESSAGES.WorkerNextStopRequest) {
      service.postMessage({
        channel: Channel.FromServiceToWorker,
        msg: {
          name: RELAY_MESSAGES.WorkerNextStopResult,
          data: { request_id: msg.data.request_id, ok: true, step: { kind: "none" } },
        },
      });
    }
    if (msg.name === RELAY_MESSAGES.WorkerFetchTextRequest) {
      const text = pageText === undefined ? { ok: false } : { ok: true, text: pageText, url: plan.url.href };
      service.postMessage({
        channel: Channel.FromServiceToWorker,
        msg: { name: RELAY_MESSAGES.WorkerFetchTextResult, data: { request_id: msg.data.request_id, ...text } },
      });
    }
    if (msg.name !== RELAY_MESSAGES.WorkerFetchBytesRequest) return;
    askedPage += 1;
    const body = typeof page === "function" ? page() : page;
    const answer =
      body === undefined
        ? { ok: false }
        : { ok: true, ...(body === "closed" ? { isPageGone: true } : { base64: btoa(String.fromCharCode(...body)) }) };
    service.postMessage({
      channel: Channel.FromServiceToWorker,
      msg: { name: RELAY_MESSAGES.WorkerFetchBytesResult, data: { request_id: msg.data.request_id, ...answer } },
    });
  });
  worker.start();
  let finishedAt = Number.POSITIVE_INFINITY;
  let result: Result<TransferOutcome, string> | undefined;
  void worker.runPlan(plan).then((outcome) => {
    result = outcome;
    finishedAt = Date.now();
  });
  await vi.advanceTimersByTimeAsync(minutes * MINUTE);
  const waits = reports.flatMap(({ waiting }) => waiting ?? []);
  return { result, seconds: finishedAt / 1000, waits, reports, askedPage, file: Object.values(written())[0] };
}

/** Compares bytes directly; `toEqual` needs most of a second for arrays of this size. */
const isSame = (file: Uint8Array | undefined, expected: Uint8Array): boolean =>
  file !== undefined && Buffer.from(file).equals(Buffer.from(expected));

const isWhole = (file: Uint8Array | undefined, count: number): boolean =>
  isSame(file, Buffer.concat(Array.from({ length: count }, (_, index) => segment(index))));

describe("a stream whose server leaves single requests hanging", () => {
  it.each([
    ["does not answer", { waitMs: Infinity }],
    ["answers at a trickle", { takeMs: 30 * MINUTE }],
    ["stops in the middle of the answer", { hangAt: 600 }],
  ])("asks again when it %s", async (_name, trouble) => {
    const host = streamHost(200, (index, { attempt }) => (index % 20 === 10 && attempt === 1 ? trouble : undefined));
    const { result, seconds, file, askedPage } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(result?.tag === "Ok" && result.value.incomplete).toBeUndefined();
    expect(isWhole(file, 200)).toBe(true);
    // Ten seconds of data. Ten requests hang for five seconds each, spread over four lanes.
    expect(seconds).toBeLessThan(35);
    expect(askedPage).toBe(0);
  });

  it("leaves out a segment that never arrives, but asks the page for it first", async () => {
    const host = streamHost(200, (index) => (index === 50 ? { waitMs: Infinity } : undefined));
    const { result, seconds, askedPage } = await download(host.fetchImpl);
    expect(result).toMatchObject({
      tag: "Ok",
      value: { incomplete: [{ kind: "missing_segments", missing: 1, total: 200 }] },
    });
    expect(askedPage).toBe(1);
    expect(seconds).toBeLessThan(120);
  });

  it("takes such a segment from the page when the page gets it", async () => {
    const host = streamHost(200, (index) => (index === 50 ? { waitMs: Infinity } : undefined));
    const { result, seconds, file } = await download(host.fetchImpl, undefined, segment(50));
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isWhole(file, 200)).toBe(true);
    expect(seconds).toBeLessThan(40);
  });
});

describe("a stream whose server falls silent as a whole", () => {
  it("waits for it, says so, and loses nothing", async () => {
    const isSilent = (): boolean => Date.now() > 5_000 && Date.now() < 5_000 + 3 * MINUTE;
    const host = streamHost(200, () => (isSilent() ? { waitMs: Infinity } : undefined));
    const { result, seconds, file, waits } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(result?.tag === "Ok" && result.value.incomplete).toBeUndefined();
    expect(isWhole(file, 200)).toBe(true);
    expect(seconds).toBeLessThan(5 + 180 + 30);
    expect(waits).toEqual(["no_answer"]);
    // It is asked now and then, not hammered.
    expect(host.requests.filter(({ at }) => at > 5_000 && at < 185_000).length).toBeLessThan(20);
  });

  it("accepts a server that is always slow to answer", async () => {
    const host = streamHost(12, () => ({ waitMs: 50_000 }));
    const { result, file } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isWhole(file, 12)).toBe(true);
  });
});

describe("a stream whose server limits requests", () => {
  it("outlasts a lockout of five minutes", async () => {
    const isLocked = (): boolean => Date.now() > 5_000 && Date.now() < 5_000 + 5 * MINUTE;
    const host = streamHost(200, () => (isLocked() ? { status: 429 } : undefined));
    const { result, seconds, file, waits } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isWhole(file, 200)).toBe(true);
    expect(seconds).toBeLessThan(5 + 300 * (1 + 1 / 6) + 20);
    expect(new Set(waits)).toEqual(new Set(["rate_limit"]));
    expect(host.requests.filter(({ at }) => at > 5_000 && at < 305_000).length).toBeLessThan(35);
  });

  it("waits for it when even the playlist is refused, as right after another download", async () => {
    const host = streamHost(50, () => undefined);
    const isLocked = (): boolean => Date.now() < 40_000;
    const fetchImpl: FetchLike = async (url, init) => (isLocked() ? reply(429) : host.fetchImpl(url, init));
    const { result, seconds, file, waits } = await download(fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isWhole(file, 50)).toBe(true);
    expect(waits[0]).toBe("rate_limit");
    expect(seconds).toBeLessThan(40 * (1 + 1 / 6) + 5);
  });

  it("does not wait when only the page may have the playlist", async () => {
    const host = streamHost(50, () => undefined);
    const playlist = ["#EXTM3U", ...Array.from({ length: 50 }, (_, index) => `#EXTINF:4,\n${index}.ts`), "#EXT-X-ENDLIST"];
    const fetchImpl: FetchLike = async (url, init) => (url.endsWith(".m3u8") ? reply(429) : host.fetchImpl(url, init));
    const { result, seconds } = await download(fetchImpl, undefined, undefined, playlist.join("\n"));
    expect(result).toMatchObject({ tag: "Ok" });
    expect(seconds).toBeLessThan(10);
  });

  it("is as fast as before once the limit is over, when the rest fits into what was accepted", async () => {
    // Requests that were running when the limit began still succeed. They are no sign of its end.
    let lockedAt: number | undefined;
    const host = streamHost(400, (index) => {
      if (index === 250) lockedAt ??= Date.now();
      const isLocked = lockedAt !== undefined && Date.now() < lockedAt + 10_000;
      return isLocked ? { status: 429 } : undefined;
    });
    const { result, seconds, file } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isWhole(file, 400)).toBe(true);
    // Twenty seconds of data and the pause, which ends at most four seconds late.
    expect(seconds).toBeLessThan(20 + 10 + 4 + 2);
  });

  it("does not make every track and every download of a server find out about its limit", async () => {
    // Locks out whoever makes more than 60 requests in 5 s: full speed is 20 a second, half of it 10.
    let log: number[] = [];
    let lockedUntil = 0;
    let lockouts = 0;
    const host = streamHost(300, () => {
      const now = Date.now();
      if (now < lockedUntil) return { status: 429 };
      log = [...log.filter((at) => now - at < 5_000), now];
      if (log.length <= 60) return undefined;
      lockouts += 1;
      lockedUntil = now + 30_000;
      log = [];
      return { status: 429 };
    });
    const { worker } = makeWorker(host.fetchImpl);
    const plan = (id: string): DownloadPlan =>
      planFor("https://cdn.test/v.m3u8", { extension: "m2ts", download_id: id });
    const results: string[] = [];
    void (async () => {
      results.push((await worker.runPlan(plan("a"))).tag);
      results.push(...(await Promise.all([worker.runPlan(plan("b")), worker.runPlan(plan("c"))])).map(({ tag }) => tag));
    })();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(results).toEqual(["Ok", "Ok", "Ok"]);
    expect(lockouts).toBe(1);
  });

  it("does not remember every server that a playlist can name", async () => {
    const count = 150;
    const playlist = ["#EXTM3U", ...Array.from({ length: count }, (_, i) => `#EXTINF:4,\nhttps://s${i}.test/${i}.ts`), "#EXT-X-ENDLIST"];
    const host = fakeHost(({ url }) => ({
      body: url.endsWith(".m3u8") ? new TextEncoder().encode(playlist.join("\n")) : segment(Number(/(\d+)\.ts$/u.exec(url)?.[1])),
    }));
    const { worker, written } = makeWorker(host.fetchImpl);
    const running = worker.runPlan(planFor("https://cdn.test/v.m3u8", { extension: "m2ts" }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await running).toMatchObject({ tag: "Ok" });
    expect(isWhole(Object.values(written())[0], count)).toBe(true);
    expect((worker as unknown as { paces: { size: number } }).paces.size).toBe(100);
  });

  it("does not hold up the others for one segment that is forbidden", async () => {
    const host = streamHost(200, (index, { attempt }) =>
      index === 20 && attempt === 1 ? { status: 429 } : index === 21 ? { status: 403 } : undefined,
    );
    const { result, seconds } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok", value: { incomplete: [{ missing: 1 }] } });
    expect(seconds).toBeLessThan(60);
  });
});

describe("a stream whose connection is lost", () => {
  /** True for 30 seconds, from the third second on. */
  const isOut = (): boolean => Date.now() > 3_000 && Date.now() < 33_000;

  it.each([
    ["nothing gets through", { isUnreachable: true }],
    ["its server is down", { status: 503 }],
  ])("waits while %s, says so, and loses nothing", async (_name, trouble) => {
    // What was on its way when the connection was lost breaks off.
    const host = streamHost(200, () =>
      isOut() ? trouble : Date.now() > 2_800 && Date.now() <= 3_000 ? { breakAt: 600 } : undefined,
    );
    const { result, seconds, file, waits, askedPage } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(result?.tag === "Ok" && result.value.incomplete).toBeUndefined();
    expect(isWhole(file, 200)).toBe(true);
    expect(new Set(waits)).toEqual(new Set(["no_connection"]));
    // Ten seconds of data, the outage, and at most one pause more.
    expect(seconds).toBeLessThan(10 + 30 + 15 + 1);
    // At most for the four that broke off before anything pointed to the connection.
    expect(askedPage).toBeLessThanOrEqual(4);
    // One request now and then, not one for every lane.
    expect(host.requests.filter(({ at }) => at > 3_500 && at < 33_000).length).toBeLessThan(12);
  });

  it.each([
    ["nothing gets through", { isUnreachable: true }],
    ["the server is silent", { waitMs: Infinity }],
  ])("is not fooled by what the browser has in its cache while %s", async (_name, trouble) => {
    const host = streamHost(200, () => (isOut() ? trouble : undefined));
    const cached = new Set<string>();
    const fetchImpl: FetchLike = async (url, init) => {
      if (cached.has(url) && init?.cache !== "no-store") return reply(200, segment(Number(/(\d+)\.ts$/u.exec(url)?.[1])));
      const response = await host.fetchImpl(url, init);
      if (url.endsWith(".ts")) cached.add(url);
      return response;
    };
    const { result, file } = await download(fetchImpl);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(result?.tag === "Ok" && result.value.incomplete).toBeUndefined();
    expect(isWhole(file, 200)).toBe(true);
  });

  it("still leaves out a single segment that is not to be had", async () => {
    const host = streamHost(200, (index) => (index === 50 ? { isUnreachable: true } : undefined));
    const { result, seconds, waits } = await download(host.fetchImpl);
    expect(result).toMatchObject({ tag: "Ok", value: { incomplete: [{ missing: 1, total: 200 }] } });
    expect(seconds).toBeLessThan(20);
    expect(waits).toEqual([]);
  });

  it("does not wait for a server that has never answered", async () => {
    const host = streamHost(200, () => ({ isUnreachable: true }));
    const { result, seconds } = await download(host.fetchImpl);
    expect(result).toEqual({ tag: "Err", error: "Required segment was invalid, aborting download." });
    expect(seconds).toBeLessThan(10);
  });

  it("gives up after half an hour, and at once then", async () => {
    const host = streamHost(200, () => (Date.now() > 3_000 ? { isUnreachable: true } : undefined));
    const { result, seconds } = await download(host.fetchImpl, undefined, undefined, undefined, { minutes: 60 });
    expect(result).toEqual({ tag: "Err", error: "The connection was lost and did not come back" });
    expect(seconds).toBeGreaterThan(29 * 60);
    expect(seconds).toBeLessThan(32 * 60);
  });

  it("does not hold a lost connection against the page, either", async () => {
    // Only the page may have the segments, and it has no connection for a while.
    const host = streamHost(60, () => (isOut() ? { isUnreachable: true } : { status: 403 }));
    let lastAsked = 0;
    const asked = new Map<number, number>();
    const base = host.fetchImpl;
    const fetchImpl: FetchLike = (url, init) => {
      lastAsked = Number(/\/(\d+)\.ts$/u.exec(url)?.[1] ?? lastAsked);
      return base(url, init);
    };
    const { result } = await download(fetchImpl, undefined, () => {
      asked.set(lastAsked, Date.now());
      return isOut() ? undefined : segment(lastAsked);
    });
    expect(result).toMatchObject({ tag: "Ok" });
    expect(result?.tag === "Ok" && result.value.incomplete).toBeUndefined();
  });

  it("ends at once with its page when only that one may have the segments", async () => {
    const host = streamHost(300, () => ({ status: 403 }));
    let count = 0;
    const { result, seconds } = await download(host.fetchImpl, undefined, () => ((count += 1) > 40 ? "closed" : segment(1)));
    expect(result).toEqual({ tag: "Err", error: "The page has to stay open for this download" });
    expect(seconds).toBeLessThan(20);
  });

  /** Video and audio in playlists of their own, 50 segments each. */
  const twoTracks = (trouble: (request: HostRequest) => Delivery | undefined) => {
    const list = (track: string): string =>
      ["#EXTM3U", ...Array.from({ length: 50 }, (_, index) => `#EXTINF:4,\n${track}/${index}.ts`), "#EXT-X-ENDLIST"].join("\n");
    return fakeHost((request) => {
      const track = /\/([va])\.m3u8$/u.exec(request.url)?.[1];
      const body = track === undefined ? segment(1) : new TextEncoder().encode(list(track));
      return { body, takeMs: track === undefined ? 200 : 0, ...trouble(request) };
    });
  };
  const twoTrackPlan = planFor("https://cdn.test/v.m3u8", {
    strategy: "m3u8_audio_video_two_sources",
    url_audio: new URL("https://cdn.test/a.m3u8"),
  });

  it("does not lose the video when the audio cannot be asked for", async () => {
    let lostAt: number | undefined;
    const host = twoTracks(({ url }) => {
      if (url.endsWith("/a.m3u8")) lostAt ??= Date.now();
      return lostAt !== undefined && Date.now() < lostAt + 30_000 ? { isUnreachable: true } : undefined;
    });
    const { result, waits } = await download(host.fetchImpl, twoTrackPlan, undefined, undefined, { ffmpeg: fakeFfmpeg() });
    expect(result).toMatchObject({ tag: "Ok" });
    expect(new Set(waits)).toEqual(new Set(["no_connection"]));
  });

  it("counts video and audio as one download", async () => {
    const { result, reports } = await download(twoTracks(() => undefined).fetchImpl, twoTrackPlan, undefined, undefined, {
      ffmpeg: fakeFfmpeg(),
    });
    expect(result).toMatchObject({ tag: "Ok" });
    const running = reports.filter(({ status }) => status === "downloading");
    const percents = running.flatMap(({ percent }) => (percent?.is_known === true ? percent.value : []));
    const bytes = running.map(({ fetched_bytes_count = 0 }) => fetched_bytes_count);
    for (const series of [percents, bytes]) expect(series).toEqual([...series].sort((a, b) => a - b));
    expect(percents.at(-1)).toBeGreaterThan(95);
    expect(percents.filter((percent) => percent <= 90).length).toBeGreaterThan(3);
    expect(bytes.at(-1)).toBeGreaterThan(50 * SEGMENT_BYTES);
  });
});

describe("single files", () => {
  const FILE = patterned(5 * 1024 * 1024);
  /** Serves FILE at 2 MB/s, whole or in parts. */
  const fileHost = (trouble: (request: HostRequest, count: number) => Delivery | undefined) => {
    let count = 0;
    return fakeHost((request) => {
      const [, start, end] = /bytes=(\d+)-(\d*)/u.exec(request.range ?? "") ?? [];
      const from = Number(start ?? 0);
      const body = FILE.subarray(from, end ? Number(end) + 1 : FILE.length);
      count += 1;
      return {
        status: request.range === undefined ? 200 : 206,
        headers: {
          "accept-ranges": "bytes",
          "content-length": String(body.length),
          ...(request.range === undefined
            ? {}
            : { "content-range": `bytes ${from}-${from + body.length - 1}/${FILE.length}` }),
        },
        body,
        takeMs: body.length / 2_000,
        ...trouble(request, count),
      };
    });
  };
  it("go on where a connection that hangs stopped", async () => {
    const host = fileHost((_, count) => (count === 1 ? { hangAt: 3 * 1024 * 1024 } : undefined));
    const plan = planFor("https://cdn.test/film.mp4", { strategy: "http_audio_video_one_source" });
    const { result, seconds, file, waits } = await download(host.fetchImpl, plan);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isSame(file, FILE)).toBe(true);
    expect(host.requests.map(({ range }) => range)).toEqual([undefined, `bytes=${3 * 1024 * 1024}-`]);
    expect(seconds).toBeLessThan(15);
    expect(waits).toEqual(["no_answer"]);
  });

  it("are asked for part by part again where only parts are served", async () => {
    const host = fileHost((_, count) => (count === 2 ? { waitMs: Infinity } : undefined));
    const plan = planFor(`https://r1.googlevideo.com/videoplayback?clen=${FILE.length}`, {
      strategy: "http_audio_video_one_source",
    });
    const { result, seconds, file } = await download(host.fetchImpl, plan);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isSame(file, FILE)).toBe(true);
    expect(seconds).toBeLessThan(15);
  });

  /** Half a minute without a connection, after the first part. */
  const lostAfterFirst = (): ((request: HostRequest, count: number) => Delivery | undefined) => {
    let lostAt: number | undefined;
    return (_, count) => {
      if (count === 2) lostAt ??= Date.now();
      return lostAt !== undefined && Date.now() < lostAt + 30_000 ? { isUnreachable: true } : undefined;
    };
  };

  it("wait for a lost connection where only parts are served", async () => {
    const host = fileHost(lostAfterFirst());
    const plan = planFor(`https://r1.googlevideo.com/videoplayback?clen=${FILE.length}`, {
      strategy: "http_audio_video_one_source",
    });
    const { result, seconds, file, waits } = await download(host.fetchImpl, plan);
    expect(result).toMatchObject({ tag: "Ok" });
    expect(isSame(file, FILE)).toBe(true);
    expect(new Set(waits)).toEqual(new Set(["no_connection"]));
    expect(seconds).toBeLessThan(3 + 30 + 16);
  });

  it.each([
    ["in parts", "https://r1.googlevideo.com/videoplayback?clen=" + FILE.length],
    ["as a whole", "https://cdn.test/audio.m4a"],
  ])("do not lose the video when the audio, served %s, cannot be asked for", async (_name, audio) => {
    let lostAt: number | undefined;
    const host = fileHost(({ url }) => {
      if (url === audio) lostAt ??= Date.now();
      return lostAt !== undefined && Date.now() < lostAt + 30_000 ? { isUnreachable: true } : undefined;
    });
    const plan = planFor("https://cdn.test/video.mp4", {
      strategy: "http_audio_video_two_sources_jsfetch",
      url_audio: new URL(audio),
    });
    const { result, waits } = await download(host.fetchImpl, plan, undefined, undefined, { ffmpeg: fakeFfmpeg() });
    expect(result).toMatchObject({ tag: "Ok" });
    expect(new Set(waits)).toEqual(new Set(["no_connection"]));
  });

  it.each([
    ["hang", () => (_: HostRequest, count: number) => (count === 2 ? { waitMs: Infinity } : undefined), "no_answer"],
    ["end with a lost connection", lostAfterFirst, "no_connection"],
  ] as const)("do not %s either when the service reads the parts itself", async (_name, trouble, reason) => {
    const host = fileHost(trouble());
    const chunks: Uint8Array[] = [];
    const reports: DownloadProgress[] = [];
    let finish: (outcome: TransferOutcome) => void = () => undefined;
    const relay = new WorkerRelay({
      runtime: { sendToTab: async () => undefined },
      worker: {
        streamDownload: () => new Promise<TransferOutcome>((resolve) => (finish = resolve)),
        sendRelayChunk: (_id: string, chunk: Uint8Array) => chunks.push(chunk),
        endRelay: () => finish({}),
      } as unknown as WorkerClient,
      fetchImpl: host.fetchImpl,
      redirects: { addressForPage: (url) => url.href, next: async () => ({ kind: "none" }) },
      onProgress: (_id, progress) => reports.push(progress),
    });
    const running = relay.fetchInRanges(
      planFor(`https://r1.googlevideo.com/videoplayback?clen=${FILE.length}`),
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await running).toMatchObject({ tag: "Ok" });
    expect(isSame(Buffer.concat(chunks), FILE)).toBe(true);
    expect(reports.map(({ waiting }) => waiting)).toContain(reason);
    expect(reports.at(-1)?.waiting).toBeUndefined();
  });

  /** The page reads the file for the service, which wants it as long as `isWanted` says so. */
  const readInPage = (host: ReturnType<typeof fileHost>, isWanted = (): boolean => true) => {
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      host.fetchImpl(url, { headers: new Headers(init.headers), signal: init.signal ?? undefined }),
    );
    const sent: Array<{ name: string; data: { data?: string; reason?: string; error?: string } }> = [];
    let endedAt = Number.POSITIVE_INFINITY;
    void handleMediaStreamRequest(
      {
        sendMessage: async (message: { msg: (typeof sent)[number] }) => {
          sent.push(message.msg);
          return { accepted: isWanted() };
        },
      } as never,
      { request_id: "r", url: "https://cdn.test/film.mp4" },
    ).then(() => {
      endedAt = Date.now();
    });
    const relayed = (): Buffer => Buffer.concat(sent.map(({ data }) => Buffer.from(data.data ?? "", "base64")));
    return { sent, relayed, endedAt: () => endedAt };
  };

  it.each([
    ["hang", () => (_: HostRequest, count: number) => (count === 2 ? { waitMs: Infinity } : undefined), "no_answer"],
    ["end with a lost connection", lostAfterFirst, "no_connection"],
    ["end with an answer that breaks off", () => (_: HostRequest, count: number) => (count === 1 ? { breakAt: 900_000 } : undefined), undefined],
  ] as const)("do not %s either when the page has to read them", async (_name, trouble, reason) => {
    const { sent, relayed } = readInPage(fileHost(trouble()));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent.at(-1)?.name).toBe(RELAY_MESSAGES.MediaStreamEnd);
    expect(isSame(relayed(), FILE)).toBe(true);
    const reasons = sent.filter(({ name }) => name === RELAY_MESSAGES.MediaStreamWaiting).map(({ data }) => data.reason);
    expect(new Set(reasons)).toEqual(new Set(reason === undefined ? [] : [reason]));
  });

  it("are not read by the page any more once the download was cancelled during an outage", async () => {
    let isWanted = true;
    const page = readInPage(
      fileHost((_, count) => (count > 1 ? { isUnreachable: true } : undefined)),
      () => isWanted,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.endedAt()).toBe(Number.POSITIVE_INFINITY);
    isWanted = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.endedAt()).toBeLessThan(40_000);
    expect(page.sent.at(-1)?.name).toBe(RELAY_MESSAGES.MediaStreamWaiting);
  });
});
