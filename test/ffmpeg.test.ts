import { describe, expect, it, vi } from "vitest";
import {
  convertArgs,
  FfmpegAbortedError,
  FfmpegInputTooLargeError,
  FfmpegOutputTooLargeError,
  FfmpegRunner,
  MAX_FFMPEG_BYTE_INPUT_BYTES,
  MAX_FFMPEG_OUTPUT_BYTES,
  mergeArgs,
  mp3Args,
  remuxTsArgs,
  type FfmpegJob,
} from "../src/transfer/ffmpeg.js";

const ffmpegState = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  failNext: false,
  writes: [] as unknown[],
  mounts: [] as unknown[],
  unmounts: [] as string[],
  execArgs: [] as string[][],
  readResult: new Uint8Array([1]),
  failLoadNext: false,
  loadCalls: 0,
  /** Set by a running job; `terminate()` calls it, the way ending the worker rejects its calls. */
  stopJob: undefined as (() => void) | undefined,
  hang: false,
}));

vi.mock("@ffmpeg/ffmpeg", () => ({
  FFFSType: { WORKERFS: "WORKERFS" },
  FFmpeg: class {
    loaded = true;

    on(): void {}

    async load(): Promise<void> {
      ffmpegState.loadCalls += 1;
      if (ffmpegState.failLoadNext) {
        ffmpegState.failLoadNext = false;
        throw new Error("wasm fetch failed");
      }
    }

    async writeFile(path: string, data: unknown): Promise<void> {
      ffmpegState.writes.push({ path, data });
    }

    async createDir(): Promise<void> {}

    async mount(fsType: string, options: unknown, mountPoint: string): Promise<boolean> {
      ffmpegState.mounts.push({ fsType, options, mountPoint });
      return true;
    }

    async unmount(mountPoint: string): Promise<void> {
      ffmpegState.unmounts.push(mountPoint);
    }

    async deleteDir(): Promise<void> {}

    async exec(args: string[]): Promise<number> {
      ffmpegState.execArgs.push(args);
      ffmpegState.active += 1;
      ffmpegState.maxActive = Math.max(ffmpegState.maxActive, ffmpegState.active);
      await new Promise<void>((resolve, reject) => {
        ffmpegState.stopJob = () => reject(new Error("called FFmpeg.terminate()"));
        if (!ffmpegState.hang) setTimeout(resolve, 10);
      }).finally(() => {
        ffmpegState.active -= 1;
      });
      if (ffmpegState.failNext) {
        ffmpegState.failNext = false;
        return 1;
      }
      return 0;
    }

    async readFile(): Promise<Uint8Array> {
      return ffmpegState.readResult;
    }

    async deleteFile(): Promise<void> {}

    terminate(): void {
      ffmpegState.stopJob?.();
    }
  },
}));
import { applyOutputFormat, normalizeOutputFormat } from "../src/plan/output-format.js";
import type { DownloadPlan } from "../src/core/types.js";

describe("ffmpeg argument builders", () => {
  it("merges with stream copy for MP4/MKV", () => {
    expect(mergeArgs("v.mp4", "a.m4a", "out.mp4", "mp4", false)).toEqual([
      "-hide_banner", "-y", "-i", "v.mp4", "-i", "a.m4a", "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "out.mp4",
    ]);
    expect(mergeArgs("v", "a", "out.mkv", "mkv", false)).toContain("out.mkv");
  });

  it("transcodes only when explicitly requested (WebM fallback args)", () => {
    const args = mergeArgs("v", "a", "out.webm", "webm", true);
    expect(args).toContain("libvpx");
    expect(args).toContain("libopus");
  });

  it("extracts MP3 and re-containers single inputs", () => {
    expect(mp3Args("in.mp4", "out.mp3")).toContain("libmp3lame");
    expect(mp3Args("in.mp4", "out.mp3")).toContain("-vn");
    expect(convertArgs("in.mp4", "out.mkv", "mkv", false)).toContain("copy");
    expect(convertArgs("in.mp4", "out.webm", "webm", true)).toContain("libvpx");
  });
});

describe("ffmpeg copy jobs", () => {
  const maps = (args: string[]): Array<string | undefined> =>
    args.flatMap((arg, index) => (arg === "-map" ? [args[index + 1]] : []));

  it("never take the timed metadata of a live recording", () => {
    // `-map 0` also selected the ID3 data stream many TS files have; MP4 and MKV refuse it.
    expect(maps(remuxTsArgs("in.m2ts", "out.mp4"))).toEqual(["0:v?", "0:a?"]);
    expect(maps(convertArgs("in.m2ts", "out.mkv", "mkv", false, "copy"))).toEqual(["0:v?", "0:a?", "0:s?", "0:t?"]);
  });

  it("take along what the container can hold", () => {
    const subtitles = (container: "mp4" | "mkv" | "webm", extras: "copy" | "convert" | "drop"): unknown => {
      const args = convertArgs("in", "out", container, false, extras);
      return [maps(args).slice(2), args[args.indexOf("-c:s") + 1]];
    };
    expect(subtitles("mkv", "copy")).toEqual([["0:s?", "0:t?"], "copy"]);
    expect(subtitles("mkv", "convert")).toEqual([["0:s?", "0:t?"], "srt"]);
    expect(subtitles("webm", "copy")).toEqual([["0:s?"], "copy"]);
    expect(subtitles("mp4", "convert")).toEqual([["0:s?"], "mov_text"]);
    expect(maps(convertArgs("in", "out", "mp4", true, "convert"))).toEqual(["0:v:0?", "0:a:0?", "0:s?"]);
    expect(maps(convertArgs("in", "out", "mkv", false, "drop"))).toEqual(["0:v?", "0:a?"]);
  });
});

describe("ffmpeg job scheduling", () => {
  it("stops a running job when it is cancelled and loads a fresh core for the next one", async () => {
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const cancel = new AbortController();
    const job: FfmpegJob = { inputs: [], args: ["out.mp4"], outputName: "out.mp4" };
    ffmpegState.hang = true;
    const running = runner.run({ ...job, signal: cancel.signal });
    await vi.waitFor(() => expect(ffmpegState.active).toBe(1));
    ffmpegState.hang = false;
    ffmpegState.loadCalls = 0;
    cancel.abort();
    await expect(running).rejects.toBeInstanceOf(FfmpegAbortedError);
    await expect(runner.run(job)).resolves.toEqual(new Uint8Array([1]));
    expect(ffmpegState.loadCalls).toBe(1);
  });

  it("runs one job at a time on a shared runner", async () => {
    ffmpegState.active = 0;
    ffmpegState.maxActive = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = {
      inputs: [{ name: "video.bin", bytes: new Uint8Array([1]) }],
      args: ["-i", "video.bin", "out.mp4"],
      outputName: "out.mp4",
    };

    await Promise.all([runner.run(job), runner.run(job)]);

    expect(ffmpegState.maxActive).toBe(1);
  });

  it("mounts staged files instead of copying them into FFmpeg memory", async () => {
    ffmpegState.writes.length = 0;
    ffmpegState.mounts.length = 0;
    ffmpegState.unmounts.length = 0;
    ffmpegState.execArgs.length = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const file = new File([new Uint8Array(1200)], "input.m2ts");

    await runner.run({
      inputs: [{ name: "input.m2ts", file }],
      args: ["-i", "input.m2ts", "-c", "copy", "output.mp4"],
      outputName: "output.mp4",
    });

    expect(ffmpegState.writes).toHaveLength(0);
    expect(ffmpegState.mounts).toEqual([{
      fsType: "WORKERFS",
      options: { blobs: [{ name: "input.m2ts", data: file }] },
      mountPoint: "/media-downloader-input",
    }]);
    expect(ffmpegState.execArgs[0]).toEqual([
      "-i",
      "/media-downloader-input/input.m2ts",
      "-c",
      "copy",
      "output.mp4",
    ]);
    expect(ffmpegState.unmounts).toEqual(["/media-downloader-input"]);
  });

  it("continues with the next job after a failure", async () => {
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = { inputs: [], args: ["out.mp4"], outputName: "out.mp4" };
    ffmpegState.failNext = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(runner.run(job)).rejects.toThrow("ffmpeg exited with 1");
    await expect(runner.run(job)).resolves.toEqual(new Uint8Array([1]));
  });

  it("serialises runToStaging with normal runs", async () => {
    ffmpegState.active = 0;
    ffmpegState.maxActive = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = {
      inputs: [],
      args: ["-i", "in", "out.mp4"],
      outputName: "out.mp4",
    };
    const target = {
      root: {
        getDirectoryHandle: async () => ({
          getFileHandle: async (name: string) => ({
            getFile: async () => new File([new Uint8Array(4096)], name),
          }),
        }),
      },
      directory: "downloads",
      filename: "out.mp4",
    };
    await Promise.all([runner.run(job), runner.runToStaging(job, target)]);
    expect(ffmpegState.maxActive).toBe(1);
  });

  it("retries loading after a transient ffmpeg load failure", async () => {
    ffmpegState.failLoadNext = true;
    ffmpegState.loadCalls = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = { inputs: [], args: ["out.mp4"], outputName: "out.mp4" };
    await expect(runner.run(job)).rejects.toThrow("wasm fetch failed");
    await expect(runner.run(job)).resolves.toEqual(new Uint8Array([1]));
    expect(ffmpegState.loadCalls).toBe(2);
  });
});

describe("ffmpeg byte-input budget", () => {
  it("rejects byte inputs above the configured budget before the core runs", async () => {
    ffmpegState.writes.length = 0;
    ffmpegState.mounts.length = 0;
    ffmpegState.execArgs.length = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/", undefined, 16);
    const job: FfmpegJob = {
      inputs: [{ name: "in.bin", bytes: new Uint8Array(17) }],
      args: ["-i", "in.bin", "out.mp4"],
      outputName: "out.mp4",
    };

    await expect(runner.run(job)).rejects.toBeInstanceOf(FfmpegInputTooLargeError);
    expect(ffmpegState.writes).toHaveLength(0);
    expect(ffmpegState.execArgs).toHaveLength(0);
  });

  it("accepts byte inputs exactly at the budget", async () => {
    const runner = new FfmpegRunner("https://extension.test/vendor/", undefined, 16);
    const job: FfmpegJob = {
      inputs: [{ name: "in.bin", bytes: new Uint8Array(16) }],
      args: ["-i", "in.bin", "out.mp4"],
      outputName: "out.mp4",
    };

    await expect(runner.run(job)).resolves.toEqual(new Uint8Array([1]));
  });

  it("does not count WORKERFS file inputs against the byte budget", async () => {
    ffmpegState.writes.length = 0;
    ffmpegState.mounts.length = 0;
    const runner = new FfmpegRunner("https://extension.test/vendor/", undefined, 1);
    const file = new File([new Uint8Array(4096)], "big.m2ts");
    const job: FfmpegJob = {
      inputs: [{ name: "big.m2ts", file }],
      args: ["-i", "big.m2ts", "out.mp4"],
      outputName: "out.mp4",
    };

    await expect(runner.run(job)).resolves.toEqual(new Uint8Array([1]));
    expect(ffmpegState.writes).toHaveLength(0);
    expect(ffmpegState.mounts).toHaveLength(1);
  });

  it("keeps the default budget at 600 MiB for byte inputs", () => {
    expect(MAX_FFMPEG_BYTE_INPUT_BYTES).toBe(600 * 1024 * 1024);
  });

  it("returns the read-back buffer without copying it a second time", async () => {
    ffmpegState.readResult = new Uint8Array([7, 8, 9]);
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = { inputs: [], args: ["out.mp4"], outputName: "out.mp4" };

    const result = await runner.run(job);

    expect(result).toBe(ffmpegState.readResult);
  });

  it("rejects a known-large output before running FFmpeg", async () => {
    const runner = new FfmpegRunner("https://extension.test/vendor/");
    const job: FfmpegJob = {
      inputs: [],
      args: ["out.mp4"],
      outputName: "out.mp4",
      expectedOutputBytes: MAX_FFMPEG_OUTPUT_BYTES + 1,
    };

    await expect(runner.run(job)).rejects.toBeInstanceOf(FfmpegOutputTooLargeError);
    expect(MAX_FFMPEG_OUTPUT_BYTES).toBe(1024 * 1024 * 1024);
  });
});

describe("output format plumbing", () => {
  it("accepts only the supported formats", () => {
    expect(normalizeOutputFormat("mkv")).toBe("mkv");
    expect(normalizeOutputFormat("mp3")).toBe("mp3");
    expect(normalizeOutputFormat("exe")).toBeUndefined();
    expect(normalizeOutputFormat(undefined)).toBeUndefined();
  });

  it("applies the format to a plan without mutating the original", () => {
    const plan = { extension: "mp4", muxer: "mp4" } as DownloadPlan;
    const converted = applyOutputFormat(plan, "mkv");
    expect(converted.extension).toBe("mkv");
    expect(converted.muxer).toBe("mkv");
    expect(converted.output_format).toBe("mkv");
    expect(plan.extension).toBe("mp4");
  });
});
