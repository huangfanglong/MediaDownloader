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
import type { WorkerClient } from "../src/extension/worker-client.js";
import { WorkerRelay } from "../src/extension/worker-relay.js";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import type { FetchLike } from "../src/transfer/fetch.js";
import { fakeHost, patterned, type Delivery, type HostRequest } from "./helpers/fake-host.js";
import { makeWorker, planFor, reply } from "./helpers/worker-harness.js";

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
  page?: Uint8Array,
  pageText?: string,
) {
  const { worker, hub, written } = makeWorker(fetchImpl);
  const reports: DownloadProgress[] = [];
  let askedPage = 0;
  const service = hub.endpoint("service");
  service.addEventListener("message", ({ data }) => {
    const { msg } = data as { msg: { name: string; data: { request_id: string; progress: DownloadProgress } } };
    if (msg.name === MSG.worker.DownloadProgress) reports.push(msg.data.progress);
    if (msg.name === RELAY_MESSAGES.WorkerFetchTextRequest) {
      const text = pageText === undefined ? { ok: false } : { ok: true, text: pageText, url: plan.url.href };
      service.postMessage({
        channel: Channel.FromServiceToWorker,
        msg: { name: RELAY_MESSAGES.WorkerFetchTextResult, data: { request_id: msg.data.request_id, ...text } },
      });
    }
    if (msg.name !== RELAY_MESSAGES.WorkerFetchBytesRequest) return;
    askedPage += 1;
    const answer = page === undefined ? { ok: false } : { ok: true, base64: btoa(String.fromCharCode(...page)) };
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
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  const waits = reports.flatMap(({ waiting }) => waiting ?? []);
  return { result, seconds: finishedAt / 1000, waits, askedPage, file: Object.values(written())[0] };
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

  it("do not hang either when the service reads the parts itself", async () => {
    const host = fileHost((_, count) => (count === 2 ? { waitMs: Infinity } : undefined));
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
    expect(reports.map(({ waiting }) => waiting)).toContain("no_answer");
    expect(reports.at(-1)?.waiting).toBeUndefined();
  });

  it("do not hang either when the page has to read them", async () => {
    const host = fileHost((_, count) => (count === 2 ? { waitMs: Infinity } : undefined));
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      host.fetchImpl(url, { headers: new Headers(init.headers), signal: init.signal ?? undefined }),
    );
    const sent: Array<{ name: string; data: { data?: string } }> = [];
    const running = handleMediaStreamRequest(
      { sendMessage: async (message: { msg: (typeof sent)[number] }) => (sent.push(message.msg), { accepted: true }) } as never,
      { request_id: "r", url: "https://cdn.test/film.mp4" },
    );
    await vi.advanceTimersByTimeAsync(MINUTE);
    await running;
    expect(sent.at(-1)?.name).toBe(RELAY_MESSAGES.MediaStreamEnd);
    const relayed = Buffer.concat(sent.map(({ data }) => Buffer.from(data.data ?? "", "base64")));
    expect(isSame(relayed, FILE)).toBe(true);
  });
});
