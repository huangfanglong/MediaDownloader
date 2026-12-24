/**
 * ffmpeg.wasm runner (single-thread @ffmpeg/core) used for YouTube 1080p+/4K merges and the
 * MP4/MKV/WebM/MP3 output options.
 *
 * Verified in a sandboxed Brave extension dedicated-worker context (no cross-origin isolation
 * needed): wrapper + core load from chrome-extension:// URLs, `classWorkerURL` must point at the
 * vendored wrapper worker, and the extension-page CSP needs `'wasm-unsafe-eval'`.
 * Licensing: the bundled core is GPL-2.0-or-later (GPLv3-compatible; see docs/THIRD_PARTY.md).
 */
import { FFmpeg, FFFSType } from "@ffmpeg/ffmpeg";

export type FfmpegContainer = "mp4" | "mkv" | "webm" | "mp3";

export type FfmpegInput =
  | { name: string; bytes: Uint8Array; file?: never }
  | { name: string; file: File; bytes?: never };

export interface FfmpegJob {
  inputs: FfmpegInput[];
  args: string[];
  outputName: string;
  /** Estimated size of the produced file, when the caller knows it (copy/remux jobs). */
  expectedOutputBytes?: number;
  /** Stops the job, also while FFmpeg is already running. */
  signal?: AbortSignal;
}

/** Minimal OPFS staging root the runner uses to verify a streamed output exists. */
export interface OpfsStagingRoot {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<{
    getFileHandle(name: string): Promise<{ getFile(): Promise<File> }>;
  }>;
}

/** Destination for an FFmpeg output that the worker writes straight into OPFS. */
export interface FfmpegStagingTarget {
  root: OpfsStagingRoot;
  directory: string;
  filename: string;
}

/** Marker the worker recognises in the output argument to switch to OPFS output. */
export const FFMPEG_OUTPUT_MARKER = "/media-downloader-out/";

/** Thrown when the worker could not put the output into OPFS; the caller falls back to memory. */
export class FfmpegStagingUnavailableError extends Error {
  constructor() {
    super("ffmpeg output staging is unavailable");
    this.name = "FfmpegStagingUnavailableError";
  }
}

/** Thrown when a job's signal stopped it. */
export class FfmpegAbortedError extends Error {
  constructor() {
    super("ffmpeg job was cancelled");
    this.name = "FfmpegAbortedError";
  }
}

/** What a file's headers say about it. */
export interface MediaFacts {
  /** Playing time in seconds, when the container states one. */
  duration?: number;
  subtitles: boolean;
  /** Files stored alongside the media, such as fonts or a cover. */
  attachments: boolean;
}

/** Injectable seam so the download worker can be unit-tested without WASM. */
export interface FfmpegRunnerLike {
  run(job: FfmpegJob): Promise<Uint8Array>;
  /** Optional streaming output: the worker writes directly into OPFS staging. */
  runToStaging?(job: FfmpegJob, target: FfmpegStagingTarget): Promise<void>;
  /** Read a file's headers; undefined when FFmpeg does not understand them. */
  inspect?(file: File): Promise<MediaFacts | undefined>;
}

/**
 * Default budget for bytes that must be copied into FFmpeg's memory filesystem.
 *
 * Byte inputs are resident roughly twice while they cross the worker boundary and land in
 * MEMFS, so a byte-input job peaks at roughly three times its combined input size (measured
 * against the shipped core: 620 MiB in → ~1.9 GiB peak; 1241 MiB in → ~3.85 GiB peak).
 * 600 MiB keeps that peak near 1.9 GiB, which a browser worker can still hold. File inputs
 * are mounted through WORKERFS and are not counted. Tests inject a smaller budget.
 *
 * Staged inputs remove the input copy, but FFmpeg still writes its output to MEMFS and the
 * wrapper copies that output back, so very large outputs remain output-memory bound. Streaming
 * the output to OPFS is the next step; until then this budget stays the safety net.
 */
export const MAX_FFMPEG_BYTE_INPUT_BYTES = 600 * 1024 * 1024;

/** Thrown before anything is handed to the wasm core when byte inputs exceed the budget. */
export class FfmpegInputTooLargeError extends Error {
  constructor(
    readonly byteLength: number,
    readonly limitBytes: number,
  ) {
    super("The downloaded media is too large to process in the browser; choose Auto or a lower quality");
    this.name = "FfmpegInputTooLargeError";
  }
}

/**
 * Default ceiling for a whole output pulled back into the caller's memory.
 *
 * Without a streamed output the file exists twice (MEMFS copy + read-back copy) before it is
 * staged, so a 1 GiB output peaks around 2 GiB. Staged/streamed outputs are budgeted separately.
 */
export const MAX_FFMPEG_OUTPUT_BYTES = 1024 * 1024 * 1024;

/** Thrown before FFmpeg runs when the produced file would not fit the memory budget. */
export class FfmpegOutputTooLargeError extends Error {
  constructor(
    readonly expectedBytes: number,
    readonly limitBytes: number,
  ) {
    super("The produced file would be too large to keep in the browser; choose Auto or a lower quality");
    this.name = "FfmpegOutputTooLargeError";
  }
}

/** ffmpeg args for merging a separate video + audio track into one container. */
export function mergeArgs(
  videoName: string,
  audioName: string,
  outputName: string,
  container: Exclude<FfmpegContainer, "mp3">,
  transcode: boolean,
): string[] {
  const args = ["-hide_banner", "-y", "-i", videoName, "-i", audioName, "-map", "0:v:0", "-map", "1:a:0"];
  if (!transcode) return [...args, "-c", "copy", outputName];
  if (container === "webm") {
    return [...args, "-c:v", "libvpx", "-b:v", "2M", "-c:a", "libopus", outputName];
  }
  return [...args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "160k", outputName];
}

/**
 * Video and audio of an input, copied. `-map 0` also selects data streams, and HLS transport streams
 * often carry one (timed ID3 metadata) that neither MP4 nor Matroska can store, which made FFmpeg
 * refuse the whole job after the download had finished.
 */
const COPY_STREAMS = ["-map", "0:v?", "-map", "0:a?", "-c", "copy"] as const;

/**
 * What a conversion does with subtitles and attachments: copy them, rewrite text subtitles in the
 * new container's own format, or leave them out. A container refuses the whole job over a single
 * stream it cannot store, so callers try these in this order.
 */
export type ExtraStreams = "copy" | "convert" | "drop";

/** The one text subtitle format every player of a container understands. */
const TEXT_SUBTITLES = { mp4: "mov_text", mkv: "srt", webm: "webvtt" } as const;

/** Which extra streams are still there after a conversion. Only Matroska can hold attached files. */
export const keptExtras = (
  container: Exclude<FfmpegContainer, "mp3">,
  extras: ExtraStreams,
): Pick<MediaFacts, "subtitles" | "attachments"> => ({
  subtitles: extras !== "drop",
  attachments: extras !== "drop" && container === "mkv",
});

function extraStreamArgs(container: Exclude<FfmpegContainer, "mp3">, extras: ExtraStreams): string[] {
  const kept = keptExtras(container, extras);
  return [
    ...(kept.subtitles ? ["-map", "0:s?", "-c:s", extras === "copy" ? "copy" : TEXT_SUBTITLES[container]] : []),
    ...(kept.attachments ? ["-map", "0:t?", "-c:t", "copy"] : []),
  ];
}

/** ffmpeg args for repackaging a transport stream as MP4 without re-encoding. */
export function remuxTsArgs(inputName: string, outputName: string): string[] {
  return ["-hide_banner", "-y", "-i", inputName, ...COPY_STREAMS, "-movflags", "+faststart", outputName];
}

/** ffmpeg args for extracting MP3 audio from a muxed/audio input. */
export function mp3Args(inputName: string, outputName: string): string[] {
  return ["-hide_banner", "-y", "-i", inputName, "-vn", "-c:a", "libmp3lame", "-q:a", "2", outputName];
}

/** ffmpeg args for re-containerising/muxing one input file. */
export function convertArgs(
  inputName: string,
  outputName: string,
  container: Exclude<FfmpegContainer, "mp3">,
  transcode: boolean,
  extras: ExtraStreams = "drop",
): string[] {
  const args = ["-hide_banner", "-y", "-i", inputName];
  const tail = [...extraStreamArgs(container, extras), outputName];
  if (!transcode) return [...args, ...COPY_STREAMS, ...tail];
  args.push("-map", "0:v:0?", "-map", "0:a:0?");
  return container === "webm"
    ? [...args, "-c:v", "libvpx", "-b:v", "2M", "-c:a", "libopus", ...tail]
    : [...args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "160k", ...tail];
}

/** Location of the vendored files (`vendor/ffmpeg/*`, `vendor/core/*`) from a worker page. */
export function defaultVendorBase(): string {
  const href = (globalThis as { location?: { href?: string } }).location?.href ?? "";
  if (href.length === 0) throw new Error("ffmpeg: cannot resolve vendor base outside a document/worker");
  return new URL("./vendor/", href).href;
}

export class FfmpegRunner implements FfmpegRunnerLike {
  private instance: FFmpeg | undefined;
  private loading: Promise<FFmpeg> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly vendorBase: string = defaultVendorBase(),
    private readonly onLog?: (line: string) => void,
    private readonly maxByteInputBytes: number = MAX_FFMPEG_BYTE_INPUT_BYTES,
    private readonly maxMemoryOutputBytes: number = MAX_FFMPEG_OUTPUT_BYTES,
  ) {}

  private async ensureLoaded(): Promise<FFmpeg> {
    if (this.instance !== undefined && this.instance.loaded) return this.instance;
    const loading = (this.loading ??= (async () => {
      const ffmpeg = new FFmpeg();
      if (this.onLog !== undefined) {
        ffmpeg.on("log", ({ message }) => this.onLog?.(message));
      }
      const base = this.vendorBase.replace(/\/?$/u, "/");
      const started = Date.now();
      await ffmpeg.load({
        classWorkerURL: new URL("ffmpeg/worker.js", base).href,
        coreURL: new URL("core/ffmpeg-core.js", base).href,
        wasmURL: new URL("core/ffmpeg-core.wasm", base).href,
      });
      this.instance = ffmpeg;
      console.info("[media-downloader] ffmpeg core ready in", Date.now() - started, "ms");
      return ffmpeg;
    })());
    try {
      const instance = await loading;
      if (this.loading === loading) this.loading = undefined;
      return instance;
    } catch (error) {
      if (this.loading === loading) this.loading = undefined;
      this.instance = undefined;
      throw error;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  run(job: FfmpegJob): Promise<Uint8Array> {
    return this.enqueue(() => this.stoppable(job.signal, () => this.runExclusive(job)));
  }

  /** Run an FFmpeg job whose output is written straight into an OPFS staging file. */
  runToStaging(job: FfmpegJob, target: FfmpegStagingTarget): Promise<void> {
    return this.enqueue(() => this.stoppable(job.signal, () => this.runStagingExclusive(job, target)));
  }

  inspect(file: File): Promise<MediaFacts | undefined> {
    return this.enqueue(() => this.probe(file));
  }

  /**
   * Run a job that its signal can stop. FFmpeg blocks its worker until it is done, so the only way
   * to interrupt it is to end that worker; the next job loads a fresh one.
   */
  private async stoppable<T>(signal: AbortSignal | undefined, job: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new FfmpegAbortedError();
    const stop = (): void => this.discardInstance();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      return await job();
    } catch (error) {
      throw signal?.aborted ? new FfmpegAbortedError() : error;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  private discardInstance(): void {
    try {
      this.instance?.terminate();
    } catch {
      /* termination is best-effort */
    }
    this.instance = undefined;
    this.loading = undefined;
  }

  private async probe(file: File): Promise<MediaFacts | undefined> {
    const mountPoint = "/media-downloader-probe";
    const report = "media-downloader-probe.txt";
    const ffmpeg = await this.ensureLoaded();
    await ffmpeg.createDir(mountPoint).catch(() => undefined);
    try {
      await ffmpeg.mount(FFFSType.WORKERFS, { blobs: [{ name: file.name, data: file }] }, mountPoint);
      // Its exit code is always -1 here; the report is what tells success from failure.
      await ffmpeg.ffprobe([
        "-v", "error", "-show_entries", "format=duration:stream=codec_type",
        "-of", "default=noprint_wrappers=1", `${mountPoint}/${file.name}`, "-o", report,
      ]);
      const text = String(await ffmpeg.readFile(report, "utf8"));
      if (!/^codec_type=/mu.test(text)) return undefined;
      const seconds = Number.parseFloat(/^duration=(.+)$/mu.exec(text)?.[1] ?? "");
      return {
        ...(Number.isFinite(seconds) && seconds > 0 ? { duration: seconds } : {}),
        subtitles: /^codec_type=subtitle$/mu.test(text),
        attachments: /^codec_type=attachment$/mu.test(text),
      };
    } catch {
      // Callers treat what they do not know as the less convenient case. The core may have trapped,
      // and the job that follows must not inherit it.
      this.discardInstance();
      return undefined;
    } finally {
      await ffmpeg.deleteFile(report).catch(() => undefined);
      await ffmpeg.unmount(mountPoint).catch(() => undefined);
      await ffmpeg.deleteDir(mountPoint).catch(() => undefined);
    }
  }

  private async runStagingExclusive(job: FfmpegJob, target: FfmpegStagingTarget): Promise<void> {
    const byteLength = job.inputs.reduce((total, input) => total + (input.bytes?.byteLength ?? 0), 0);
    if (byteLength > this.maxByteInputBytes) throw new FfmpegInputTooLargeError(byteLength, this.maxByteInputBytes);
    const ffmpeg = await this.ensureLoaded();
    if (job.signal?.aborted) throw new FfmpegAbortedError();
    const fileInputs = job.inputs.filter(
      (input): input is Extract<FfmpegInput, { file: File }> => input.file !== undefined,
    );
    const byteInputs = job.inputs.filter(
      (input): input is Extract<FfmpegInput, { bytes: Uint8Array }> => input.bytes !== undefined,
    );
    const mountPoint = "/media-downloader-input";
    let mounted = false;
    let mountDirCreated = false;
    const marker = `${FFMPEG_OUTPUT_MARKER}${target.directory}/${target.filename}`;
    const args = job.args.map((arg) => (arg === job.outputName ? marker : arg));
    try {
      if (fileInputs.length > 0) {
        await ffmpeg.createDir(mountPoint).catch(() => undefined);
        mountDirCreated = true;
        const mountedOk = await ffmpeg.mount(FFFSType.WORKERFS, {
          blobs: fileInputs.map((input) => ({ name: input.name, data: input.file })),
        }, mountPoint);
        if (!mountedOk) throw new Error("ffmpeg WORKERFS is unavailable");
        mounted = true;
      }
      for (const input of byteInputs) await ffmpeg.writeFile(input.name, input.bytes);
      const mountedPaths = new Map(fileInputs.map((input) => [input.name, `${mountPoint}/${input.name}`]));
      const exitCode = await ffmpeg.exec(args.map((arg) => mountedPaths.get(arg) ?? arg));
      if (exitCode !== 0) throw new Error(`ffmpeg exited with ${exitCode}`);
      const directory = await target.root.getDirectoryHandle(target.directory, { create: true });
      let file: File | undefined;
      try {
        file = await (await directory.getFileHandle(target.filename)).getFile();
      } catch {
        file = undefined;
      }
      if (file === undefined || file.size === 0) {
        await ffmpeg.deleteFile(`/${target.filename}`).catch(() => undefined);
        throw new FfmpegStagingUnavailableError();
      }
    } catch (error) {
      if (!job.signal?.aborted) {
        console.error("[media-downloader] ffmpeg staging failed", job.args.join(" "), String(error));
      }
      this.discardInstance();
      throw error;
    } finally {
      for (const input of byteInputs) await ffmpeg.deleteFile(input.name).catch(() => undefined);
      if (mounted) await ffmpeg.unmount(mountPoint).catch(() => undefined);
      if (mountDirCreated) await ffmpeg.deleteDir(mountPoint).catch(() => undefined);
    }
  }

  private async runExclusive(job: FfmpegJob): Promise<Uint8Array> {
    // Byte inputs are the only ones that occupy FFmpeg's memory filesystem; refuse an
    // oversized job here so every caller gets the same budget, not just the paths that
    // remembered to check.
    const byteLength = job.inputs.reduce((total, input) => total + (input.bytes?.byteLength ?? 0), 0);
    if (byteLength > this.maxByteInputBytes) {
      throw new FfmpegInputTooLargeError(byteLength, this.maxByteInputBytes);
    }
    if (job.expectedOutputBytes !== undefined && job.expectedOutputBytes > this.maxMemoryOutputBytes) {
      throw new FfmpegOutputTooLargeError(job.expectedOutputBytes, this.maxMemoryOutputBytes);
    }
    const ffmpeg = await this.ensureLoaded();
    if (job.signal?.aborted) throw new FfmpegAbortedError();
    const fileInputs = job.inputs.filter(
      (input): input is Extract<FfmpegInput, { file: File }> => input.file !== undefined,
    );
    const byteInputs = job.inputs.filter(
      (input): input is Extract<FfmpegInput, { bytes: Uint8Array }> => input.bytes !== undefined,
    );
    const mountPoint = "/media-downloader-input";
    let mountDirCreated = false;
    let mounted = false;
    try {
      if (fileInputs.length > 0) {
        await ffmpeg.createDir(mountPoint).catch(() => undefined);
        mountDirCreated = true;
        const mountedOk = await ffmpeg.mount(FFFSType.WORKERFS, {
          blobs: fileInputs.map((input) => ({ name: input.name, data: input.file })),
        }, mountPoint);
        if (!mountedOk) throw new Error("ffmpeg WORKERFS is unavailable");
        mounted = true;
      }
      for (const input of byteInputs) await ffmpeg.writeFile(input.name, input.bytes);
      const mountedPaths = new Map(fileInputs.map((input) => [input.name, `${mountPoint}/${input.name}`]));
      const args = job.args.map((arg) => mountedPaths.get(arg) ?? arg);
      const exitCode = await ffmpeg.exec(args);
      if (exitCode !== 0) throw new Error(`ffmpeg exited with ${exitCode}`);
      const output = await ffmpeg.readFile(job.outputName);
      // readFile already returns a fresh Uint8Array; wrapping it again copies the whole output.
      return output instanceof Uint8Array ? output : new TextEncoder().encode(String(output));
    } catch (error) {
      if (!job.signal?.aborted) {
        console.error("[media-downloader] ffmpeg failed", job.args.join(" "), String(error));
      }
      // A trapped WASM core cannot be reused; drop it so the next attempt loads cleanly.
      this.discardInstance();
      throw error;
    } finally {
      for (const input of byteInputs) await ffmpeg.deleteFile(input.name).catch(() => undefined);
      await ffmpeg.deleteFile(job.outputName).catch(() => undefined);
      if (mounted) await ffmpeg.unmount(mountPoint).catch(() => undefined);
      if (mountDirCreated) await ffmpeg.deleteDir(mountPoint).catch(() => undefined);
    }
  }
}
