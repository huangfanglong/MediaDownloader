/**
 * Which file a requested format produces, and what happens when FFmpeg cannot make it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportFinished } from "../src/extension/download-report.js";
import { applyOutputFormat } from "../src/plan/output-format.js";
import { FfmpegAbortedError } from "../src/transfer/ffmpeg.js";
import type { DownloadPlan } from "../src/core/types.js";
import { fakeFfmpeg, makeWorker, planFor, reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:converted");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const text = (value: string): Uint8Array => new TextEncoder().encode(value.padEnd(3000, "."));
const MOV = text("\0\0\0\u0014ftypqt  ");
const WMV = text("\u0030\u0026");
const AAC = new Uint8Array(3000).fill(0x11);
AAC.set([0xff, 0xf1, 0x50, 0x80]);

const direct = (file: string, extension: string, overrides: Partial<DownloadPlan> = {}): DownloadPlan =>
  planFor(`https://cdn.test/${file}`, {
    strategy: "http_audio_video_one_source",
    extension,
    muxer: extension,
    source_demuxer: extension,
    ...overrides,
  });
const twoTracks = (): DownloadPlan =>
  direct("video.mp4", "mp4", {
    strategy: "http_audio_video_two_sources_jsfetch",
    url_audio: new URL("https://cdn.test/audio.webm"),
  });
const reencodes = (args: readonly string[]): boolean => args.includes("libx264");

describe("requested formats", () => {
  it("refuses an impossible WebM before downloading anything", async () => {
    const fetchImpl = vi.fn(async () => reply(200, MOV));
    const { worker } = makeWorker(fetchImpl, { ffmpeg: fakeFfmpeg() });
    const outcomes = await Promise.all([
      worker.runPlan(applyOutputFormat(direct("clip.mp4", "mp4"), "webm")),
      worker.runPlan(applyOutputFormat(planFor("https://cdn.test/index.m3u8"), "webm")),
    ]);
    expect(outcomes.map((outcome) => outcome.tag)).toEqual(["Err", "Err"]);
    // The HLS address is read once to find out what it is; no media is transferred for either.
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("saves a direct file untouched when no format was asked for", async () => {
    const ffmpeg = fakeFfmpeg();
    const { worker, written } = makeWorker(async () => reply(200, MOV), { ffmpeg });
    const outcome = await worker.runPlan(direct("clip.mov", "mov", { muxer: "mp4", source_demuxer: "mp4" }));
    expect(outcome).toMatchObject({ tag: "Ok", value: { output_extension: "mov" } });
    expect(written()).toEqual({ "d1.mov": MOV });
    expect(ffmpeg.jobs).toEqual([]);
  });

  it("does not hand out an AAC file that the server called MP3 as an MP3", async () => {
    const ffmpeg = fakeFfmpeg();
    const { worker } = makeWorker(async () => reply(200, AAC), { ffmpeg });
    const outcome = await worker.runPlan(applyOutputFormat(direct("radio", "mp3"), "mp3"));
    expect(outcome).toMatchObject({ tag: "Ok", value: { output_extension: "mp3" } });
    expect(ffmpeg.jobs[0]?.args).toContain("libmp3lame");
  });

  it("repackages for MP4 first and re-encodes only when that fails", async () => {
    const plan = applyOutputFormat(direct("clip.mkv", "mkv"), "mp4");
    const copied = fakeFfmpeg({ duration: 60 });
    await makeWorker(async () => reply(200, text("x")), { ffmpeg: copied }).worker.runPlan(plan);
    expect(copied.jobs.map((job) => reencodes(job.args))).toEqual([false]);

    const refused = fakeFfmpeg({ duration: 60, fail: (job) => !reencodes(job.args) });
    const outcome = await makeWorker(async () => reply(200, text("x")), { ffmpeg: refused }).worker.runPlan(plan);
    expect(outcome.tag).toBe("Ok");
    expect(refused.jobs.map((job) => reencodes(job.args))).toEqual([false, true]);
  });

  it.each([
    ["long", 7200],
    ["of unknown length", undefined],
  ])("does not start re-encoding a video that is %s", async (_name, duration) => {
    const ffmpeg = fakeFfmpeg({ duration, fail: () => true });
    const { worker, written } = makeWorker(async () => reply(200, WMV), { ffmpeg });
    const outcome = await worker.runPlan(applyOutputFormat(direct("clip.wmv", "wmv"), "mp4"));
    expect(ffmpeg.jobs.some((job) => reencodes(job.args))).toBe(false);
    expect(outcome.tag === "Err" && outcome.error).toMatch(/cannot be repackaged as MP4/u);
    expect(written()).toEqual({});
  });

  it("re-encodes a short clip whose tracks do not fit together as they are", async () => {
    const ffmpeg = fakeFfmpeg({ duration: 60, fail: (job) => !reencodes(job.args) });
    const { worker } = makeWorker(async () => reply(200, text("x")), { ffmpeg });
    expect((await worker.runPlan(twoTracks())).tag).toBe("Ok");
    expect(ffmpeg.jobs.map((job) => reencodes(job.args))).toEqual([false, true]);
  });
});

describe("subtitles and attachments", () => {
  const subtitlesOf = (args: readonly string[]): string | undefined =>
    args.includes("0:s?") ? args[args.indexOf("-c:s") + 1] : undefined;
  const convert = async (format: "mp4" | "mkv", options: Parameters<typeof fakeFfmpeg>[0]) => {
    const ffmpeg = fakeFfmpeg({ duration: 7200, ...options });
    const { worker } = makeWorker(async () => reply(200, text("x")), { ffmpeg });
    const source = format === "mkv" ? direct("talk.webm", "webm") : direct("film.mkv", "mkv");
    const outcome = await worker.runPlan(applyOutputFormat(source, format));
    return { outcome, tried: ffmpeg.jobs.map((job) => subtitlesOf(job.args)) };
  };

  it("are copied into MKV, and text subtitles are carried over to MP4", async () => {
    const both = { subtitles: true, attachments: true };
    const mkv = await convert("mkv", { extras: both });
    expect(mkv.tried).toEqual(["copy"]);
    expect(mkv.outcome.tag === "Ok" && mkv.outcome.value.incomplete).toBeUndefined();
    const mp4 = await convert("mp4", { extras: both });
    expect(mp4.tried).toEqual(["mov_text"]);
    // The subtitles made it, but MP4 has no place for attached files, whatever the job reports.
    expect(mp4.outcome).toMatchObject({ value: { incomplete: [{ kind: "dropped_streams", streams: ["attachments"] }] } });
    const subtitlesOnly = await convert("mp4", { extras: { subtitles: true } });
    expect(subtitlesOnly.outcome.tag === "Ok" && subtitlesOnly.outcome.value.incomplete).toBeUndefined();
  });

  it("are rewritten when the container cannot take them as they are", async () => {
    const { outcome, tried } = await convert("mkv", { extras: { subtitles: true }, fail: (job) => subtitlesOf(job.args) === "copy" });
    expect(tried).toEqual(["copy", "srt"]);
    expect(outcome.tag === "Ok" && outcome.value.incomplete).toBeUndefined();
  });

  it("are not lost without a word when nothing else works", async () => {
    const { outcome, tried } = await convert("mkv", {
      extras: { subtitles: true },
      fail: (job) => subtitlesOf(job.args) !== undefined,
    });
    expect(tried).toEqual(["copy", "srt", undefined]);
    if (outcome.tag === "Err") throw new Error(outcome.error);
    expect(outcome.value.incomplete).toEqual([{ kind: "dropped_streams", streams: ["subtitles"] }]);
    expect(reportFinished(direct("talk.webm", "webm"), outcome.value)).toMatchObject({
      notification: {
        type: "download_incomplete",
        message: "clip.mkv: its subtitles do not fit into this format",
      },
    });
  });

  it("cost a file without any of them no extra attempt", async () => {
    const { outcome, tried } = await convert("mkv", { extras: {}, fail: () => true });
    expect(outcome.tag).toBe("Err");
    expect(tried).toEqual([undefined]);
  });

  it("are mentioned even when only the failed attempts gave them away", async () => {
    const { outcome } = await convert("mkv", { extras: undefined, fail: (job) => subtitlesOf(job.args) !== undefined });
    if (outcome.tag === "Err") throw new Error(outcome.error);
    expect(outcome.value.incomplete).toEqual([{ kind: "dropped_streams", streams: [] }]);
    expect(reportFinished(direct("talk.webm", "webm"), outcome.value).notification.message).toBe(
      "clip.mkv: its subtitles or attachments do not fit into this format",
    );
  });
});

describe("cancelling during FFmpeg", () => {
  it("stops the running job, frees the next download and leaves no file behind", async () => {
    const cancel = new AbortController();
    const cancelWaiting = new AbortController();
    const started = vi.fn();
    const ffmpeg = fakeFfmpeg({
      run: (job) =>
        job.signal === cancel.signal
          ? new Promise((_, reject) => {
              started();
              job.signal?.addEventListener("abort", () => reject(new FfmpegAbortedError()));
            })
          : Promise.resolve(),
    });
    const { worker, written } = makeWorker(async () => reply(200, text("x")), { ffmpeg });
    const plan = (download_id: string): DownloadPlan => ({ ...twoTracks(), download_id });
    const running = worker.runPlan(plan("running"), cancel.signal);
    await vi.waitFor(() => expect(started).toHaveBeenCalled());

    // A cancelled download must not wait for the conversion in front of it.
    const waiting = worker.runPlan(plan("waiting"), cancelWaiting.signal);
    cancelWaiting.abort();
    expect((await waiting).tag).toBe("Err");

    const next = worker.runPlan(plan("next"));
    cancel.abort();
    expect(await running).toEqual({ tag: "Err", error: "user_abort" });
    expect((await next).tag).toBe("Ok");
    expect(Object.keys(written())).toEqual(["next.mp4"]);
    expect(ffmpeg.jobs).toHaveLength(2);
  });
});
