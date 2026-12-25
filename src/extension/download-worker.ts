/**
 * Offscreen download worker (module worker).
 *
 * Evidence: 04-download-transfer.md §2.1-§2.3 and 01-messaging-runtime.md §2. The original
 * worker answers `is_ready` on `BroadcastChannel("worker_service")`, receives serde-encoded
 * download plans (`download`), fetches/assembles them (HLS segment path or libav js-fetch path),
 * stages the output in OPFS, then posts `download_result` with a blob URL, or `download_error`.
 *
 * The worker assembles progressive HTTP responses and HLS segment lists, with FFmpeg used for
 * remuxing, muxing, and format conversion. DASH segment resolution is not implemented, so those
 * plans are rejected before any transfer rather than producing a broken file.
 */
import { Channel } from "../protocol/channels.js";
import { MSG, type DownloadProgressPayload } from "../protocol/messages.js";
import { RELAY_MESSAGES } from "../protocol/rebuild-messages.js";
import { decode } from "../protocol/serde.js";
import type { BroadcastChannelLike } from "./gateways.js";
import type {
  DownloadPlan,
  DownloadProgress,
  IncompleteReason,
  TransferOutcome,
  WaitReason,
} from "../core/types.js";
import {
  PROGRESS_INTERVAL_MS,
  TransferStrategy,
  httpFailureReason,
  isHlsStrategy,
  otherFailureReason,
} from "../core/types.js";
import { IN_PROGRESS_PERCENT_MAX, percentFromBytes, percentFromRatio } from "../core/progress.js";
import { err, ok, type Result } from "../core/option.js";
import {
  MAX_HLS_MANIFEST_BYTES,
  closestHeightIndex,
  parsePlaylist,
  selectAudioRendition,
} from "../manifests/hls.js";
import { looksLikeJsonText, parseJsonMediaManifest } from "../manifests/json-manifest.js";
import {
  MIN_OUTPUT_BYTES,
  buildSegmentRequests,
  checkOutputCompleteness,
  classifySegmentFailure,
  concatenate,
  isTooManyFailedSegments,
} from "../transfer/assemble.js";
import type { HlsInitSegment, HlsSegment as TransferSegment, SegmentDescriptor } from "../transfer/assemble.js";
import type { HlsSegment as ParsedSegment } from "../manifests/hls.js";
import { checkedFetch, type RedirectStep } from "../transfer/checked-fetch.js";
import {
  headersForPlan,
  fetchBytes,
  linkedController,
  scopedHeadersFor,
  type FetchLike,
} from "../transfer/fetch.js";
import { HostPace } from "../transfer/host-pace.js";
import { resolveTransferLimits, type TransferLimits } from "../transfer/limits.js";
import { Outage } from "../transfer/outage.js";
import {
  convertArgs,
  defaultVendorBase,
  keptExtras,
  FfmpegAbortedError,
  FfmpegInputTooLargeError,
  FfmpegOutputTooLargeError,
  FfmpegStagingUnavailableError,
  FfmpegRunner,
  mergeArgs,
  mp3Args,
  remuxTsArgs,
  type ExtraStreams,
  type FfmpegJob,
  type FfmpegRunnerLike,
  type MediaFacts,
} from "../transfer/ffmpeg.js";
import { bytesForRange, parseByteRange } from "../transfer/range-integrity.js";
import { declaredSize, fetchRanged, isRangeBoundCdn } from "../transfer/ranged.js";
import { fetchResumable } from "../transfer/resume.js";
import { endingReasonToMessage } from "../transfer/save.js";
import { muxFragmentedMp4ToSink } from "../transfer/mux-fmp4.js";
import { normalizeMediaOutputExtension } from "../transfer/sniff.js";
import { StallWatch, type WatchedRequest } from "../transfer/stall-watch.js";
import {
  DEFAULT_SEGMENT_CONCURRENCY,
  SERVER_UNREACHABLE,
  abortedError,
  disconnectedError,
  isConnectionError,
  networkError,
  otherError,
  isTerminalRetryError,
  withRetry,
  withSegmentRetry,
  MANIFEST_RETRY_POLICY,
  type RetryError,
} from "../transfer/retry.js";
import { isSafeManifestChildUrl, isSafeSegmentUrl } from "../transfer/url-safety.js";
import { PAGE_GONE, isPageRelayEligible } from "../transfer/relay-policy.js";
import { BoundedCache } from "./bounded-cache.js";
import { fetchAdapter } from "./fetch-adapter.js";
import {
  createStagedFile,
  openOpfsRoot,
  openStagedFile,
  purgeStaging,
  removeAbandonedFile,
  removeStagedFile,
  STAGING_DIRECTORY,
  type OpfsRoot,
  type StagedFile,
} from "./staging.js";

/** Segment fetch concurrency proven in the original (semaphore 4, 1 when throttled). */
export const SEGMENT_CONCURRENCY = DEFAULT_SEGMENT_CONCURRENCY;
export const THROTTLED_SEGMENT_CONCURRENCY = 1;

/** Refusals (HTTP 403) after which a segment counts as forbidden, even while requests are limited. */
const MAX_FORBIDDEN_REPLIES = 8;

/** Servers whose request limits are remembered at once. */
const MAX_KNOWN_SERVERS = 100;

/** Time a server has to show that it still answers at all. */
const ALIVE_CHECK_TIMEOUT_MS = 10_000;

/** Lost connections after which a request that still fails is itself to blame. */
const MAX_OUTAGES = 5;

/** Servers of one download that get the page's headers. */
const MAX_DRESSED_SERVERS = 50;

/** With separate audio: where in the percentage the video ends. Its playlists do not tell their sizes. */
const VIDEO_PERCENT = 90;

/** Largest whole file accepted in reply to a byte-range segment request that ignored the range. */
const MAX_UNRANGED_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Containers whose usual codecs MP4 can store as they are. Repackaging them is instant and lossless,
 * so it is tried before re-encoding.
 */
const MP4_FRIENDLY_SOURCES: ReadonlySet<string> = new Set([
  "3g2", "3gp", "f4v", "flv", "m2t", "m2ts", "m4a", "m4v", "mkv", "mov", "mts", "ts",
]);

/** In-browser transcode budget: beyond this, VP8/x264 conversion is far slower than a download. */
const MAX_TRANSCODE_SECONDS = 180;

function extensionForUrl(url: URL): string | undefined {
  const match = /\.(mp4|m4v|m4a|webm|mkv|mov|mp3|ogg|ts)(?:[?#]|$)/iu.exec(url.pathname);
  return match?.[1]?.toLowerCase();
}

export interface DownloadWorkerDeps {
  channel: BroadcastChannelLike;
  fetchImpl: FetchLike;
  /** OPFS root; when absent the worker reports a staging error. */
  openRoot: () => Promise<OpfsRoot | undefined>;
  now?: () => number;
  /** ffmpeg.wasm runner for 1080p+/4K merges and MP4/MKV/WebM/MP3 outputs. */
  ffmpeg?: FfmpegRunnerLike;
  /** In-memory body ceilings; production uses the defaults, tests may shrink them. */
  limits?: Partial<TransferLimits>;
  /** First rate-limit pause; production uses 1s, tests may shorten it. */
  rateLimitBaseDelayMs?: number;
}

interface ActiveDownload {
  controller: AbortController;
  lastProgressAt: number;
  lastProgressWasKnown?: boolean;
}

/** The service answers after two seconds at the latest, see redirects.ts. */
const NEXT_STOP_TIMEOUT_MS = 5_000;
const HOSTS_TIMEOUT_MS = 5_000;

/** Messages that answer a question of the worker. */
const ANSWERS: ReadonlySet<string> = new Set([
  RELAY_MESSAGES.WorkerFetchTextResult,
  RELAY_MESSAGES.WorkerFetchBytesResult,
  RELAY_MESSAGES.WorkerNextStopResult,
  RELAY_MESSAGES.WorkerHostsResult,
]);

const PAGE_IS_GONE = Symbol("the page is gone");

/** Text of a playlist and the address it finally came from, where relative addresses in it start. */
interface PlaylistText {
  text: string;
  url: URL;
}

/** One line about a failed request. A refusal and a lost connection are complete sentences already. */
function failureText(error: RetryError, { prefix = "", address = "" } = {}): string {
  const { kind, message } = error;
  if ((kind === "refused" || kind === "disconnected") && message !== undefined) return message;
  if (kind === "network") return SERVER_UNREACHABLE;
  const status = error.status !== undefined ? ` ${error.status}` : "";
  return `${prefix}${kind}${status}: ${message ?? "download failed"}${address === "" ? "" : ` (${address})`}`;
}

/** A finished staged file plus the metadata the transfer paths need. */
interface StagedTransfer {
  filename: string;
  blobUrl: string;
  file: File;
  extension: string;
  totalBytes: number;
}

/** A staged source that will feed an FFmpeg conversion instead of being saved directly. */
interface ConversionInput {
  name: string;
  file: File;
  filename: string;
  blobUrl: string;
  totalBytes: number;
  cleanup: () => Promise<void>;
}

type TrackProgress = (fetchedBytes: number, totalBytes?: number, waiting?: WaitReason) => void;

/**
 * A requested format this plan can never produce, checked before anything is downloaded. WebM is
 * only ever a stream copy (the bundled encoder is far too slow for it), so it needs a WebM source;
 * HLS is assembled as MP4 or MPEG-TS.
 */
function impossibleFormat(plan: DownloadPlan): string | undefined {
  if (plan.output_format !== "webm") return undefined;
  if (isHlsStrategy(plan.strategy)) return "WebM is not available for this stream; choose MP4, MKV or Auto";
  return (plan.source_demuxer ?? extensionForUrl(plan.url)) === "webm"
    ? undefined
    : "WebM output needs a WebM source; choose a WebM quality or keep Auto";
}

/**
 * Without a requested format this strategy has nothing to convert: the plan's extension is the
 * server's own description of the file. Comparing it with the demuxer name sent plain .mov and .3gp
 * files through FFmpeg (or into an error) just because the two differ.
 */
const isSavedAsIs = (plan: DownloadPlan): boolean =>
  plan.output_format === undefined && plan.strategy === TransferStrategy.HttpAudioVideoOneSource;

/** The container of the plan's source, by all that is known before it arrives. */
const expectedExtension = (plan: DownloadPlan): string =>
  isSavedAsIs(plan) ? plan.extension : (plan.source_demuxer ?? extensionForUrl(plan.url) ?? plan.extension ?? "bin");

/** Stage a single file. Its first bytes tell the container, which servers often name wrong. */
async function stageFirstBytes(
  root: OpfsRoot,
  downloadId: string,
  expected: string,
  bytes: Uint8Array,
): Promise<{ staged: StagedFile; extension: string }> {
  const sniffed = normalizeMediaOutputExtension(expected, bytes, true);
  // Same spelling as assembled HLS streams: `.ts` is also a source-code extension.
  const extension = sniffed === "ts" ? "m2ts" : sniffed;
  return { staged: await createStagedFile(root, `${downloadId}.${extension}`), extension };
}

/** What the steps of one transfer share. */
interface TransferContext {
  /** The file of the plan, when somebody else has fetched it. */
  relayed?: StagedTransfer;
  /** Collects why the output is not the whole media. */
  gaps: IncompleteReason[];
  /** The plan's own playlist when it was already read to resolve the plan. */
  playlist?: PlaylistText;
  /** The last request that was answered as it should be. Asking again shows whether the server is there. */
  delivered?: { url: string; range?: string; headers: Headers };
  /** Set while the connection is looked after; whoever misses it waits for the same answer. */
  reconnecting?: Promise<Connection>;
  /** Servers whose requests carry the page's headers. */
  dressed: Set<string>;
}

/** After a request without an answer: others get one, or do again after a while, or never did. */
type Connection = "fine" | "back" | "lost";

/** The part of a download that one of its playlists is. */
interface TrackShare {
  fromPercent: number;
  toPercent: number;
  bytesBefore: number;
}

/** One reason of each kind for the whole file; the counts of its tracks are added up. */
function mergeGaps(gaps: readonly IncompleteReason[]): IncompleteReason[] {
  const missing = gaps.filter((gap) => gap.kind === "missing_segments");
  const live = gaps.find((gap) => gap.kind === "live_window");
  const dropped = gaps.filter((gap) => gap.kind === "dropped_streams");
  const seconds = Math.max(0, ...missing.map((gap) => gap.seconds ?? 0));
  return [
    ...(missing.length === 0
      ? []
      : [
          {
            kind: "missing_segments" as const,
            missing: missing.reduce((sum, gap) => sum + gap.missing, 0),
            total: missing.reduce((sum, gap) => sum + gap.total, 0),
            ...(seconds > 0 ? { seconds } : {}),
          },
        ]),
    ...(live === undefined ? [] : [live]),
    ...(dropped.length === 0
      ? []
      : [{ kind: "dropped_streams" as const, streams: [...new Set(dropped.flatMap((gap) => gap.streams))] }]),
  ];
}

/** Remember what a finished job had to leave out of the extra streams its input has. */
function noteOmitted(
  context: TransferContext,
  facts: MediaFacts | undefined,
  kept: Pick<MediaFacts, "subtitles" | "attachments"> = { subtitles: false, attachments: false },
): void {
  const streams = (["subtitles", "attachments"] as const).filter((kind) => facts?.[kind] === true && !kept[kind]);
  if (streams.length > 0) context.gaps.push({ kind: "dropped_streams", streams });
}

export class DownloadWorker {
  private readonly deps: DownloadWorkerDeps;
  private readonly active = new Map<string, ActiveDownload>();
  /** Files that the service or a page is fetching and passing on. */
  private readonly relay = new Map<string, {
    plan: DownloadPlan;
    root: OpfsRoot;
    /** The expected container, and the real one once something has arrived. */
    extension: string;
    staged?: StagedFile;
    bytes: number;
    totalBytes?: number;
  }>();
  private readonly now: () => number;
  private readonly limits: TransferLimits;
  /**
   * Plan whose ffmpeg job owns the runner right now. ffmpeg.wasm reports its advancement as
   * log lines, which are the only liveness signal during a silent remux: forwarding them as
   * that plan's progress re-arms the transfer's silence window (service side) and keeps the
   * panel's finalizing state current.
   */
  private activeFfmpegPlanId: string | undefined;
  private lastFfmpegReportAt = 0;
  /** Serialises every ffmpeg job so the active-plan log marker has one owner. */
  private ffmpegTail: Promise<void> = Promise.resolve();
  private announcedReady = false;
  /** What is known about the servers that streams come from. A playlist can name thousands. */
  private readonly paces = new BoundedCache<string, HostPace>(MAX_KNOWN_SERVERS, Number.POSITIVE_INFINITY);
  /** Questions the service has not answered yet, by request id. */
  private readonly questions = new Map<string, (answer: Record<string, unknown>) => void>();

  constructor(deps: DownloadWorkerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.limits = resolveTransferLimits(deps.limits);
  }

  /** Announce readiness and start serving the worker channel. */
  start(announce = true): void {
    this.deps.channel.addEventListener("message", (event) => {
      void this.onMessage(event.data);
    });
    if (announce) this.announceReady();
  }

  /** Tell waiting clients the worker can accept work. */
  announceReady(): void {
    this.announcedReady = true;
    this.post(MSG.worker.IsReadySuccess, null, Channel.FromWorkerToService);
  }

  /**
   * FFmpeg log lines double as its progress report: it emits them only while the job actually
   * advances, so each line is living progress for the plan currently remuxing. Throttled to the
   * same cadence as transfer progress so a chatty stderr does not flood the message channel.
   */
  onFfmpegLog(line: string): void {
    void line;
    const planId = this.activeFfmpegPlanId;
    if (planId === undefined) return;
    const now = this.now();
    if (now - this.lastFfmpegReportAt < PROGRESS_INTERVAL_MS) return;
    this.lastFfmpegReportAt = now;
    this.emitProgress(planId, { status: "finalizing" });
  }

  private async onMessage(raw: unknown): Promise<void> {
    const envelope = raw as { msg?: { name?: string; data?: unknown }; channel?: number };
    if (!envelope?.msg) return;
    if (envelope.channel === Channel.FromServiceToWorker) {
      if (ANSWERS.has(envelope.msg.name ?? "")) {
        const answer = envelope.msg.data as Record<string, unknown> | undefined;
        this.questions.get(String(answer?.request_id))?.(answer?.ok === true ? answer : {});
        return;
      }
      if (envelope.msg.name === MSG.worker.IsReady) {
        if (this.announcedReady) {
          this.post(MSG.worker.IsReadySuccess, null, Channel.FromWorkerToService);
        }
        return;
      }
      if (envelope.msg.name === MSG.worker.Download) {
        await this.onDownload(envelope.msg.data);
        return;
      }
      if (envelope.msg.name === RELAY_MESSAGES.WorkerRelayStart) {
        const relayData = envelope.msg.data;
        this.enqueueRelay(() => this.onRelayStart(relayData));
        return;
      }
      if (envelope.msg.name === RELAY_MESSAGES.WorkerRelayChunk) {
        const relayData = envelope.msg.data;
        this.enqueueRelay(() => this.onRelayChunk(relayData));
        return;
      }
      if (envelope.msg.name === RELAY_MESSAGES.WorkerRelayEnd) {
        const relayData = envelope.msg.data;
        this.enqueueRelay(() => this.onRelayEnd(relayData));
        return;
      }
      if (envelope.msg.name === RELAY_MESSAGES.WorkerRelayAbort) {
        const relayData = envelope.msg.data;
        this.enqueueRelay(() => this.onRelayAbort(relayData));
        return;
      }
      if (envelope.msg.name === MSG.worker.AbortDownload) {
        const data = envelope.msg.data as { download_id: string };
        const stop = (): void => this.active.get(data.download_id)?.controller.abort();
        stop();
        // The last bytes of a relayed file may still be in the queue, and its conversion comes after them.
        this.enqueueRelay(async () => stop());
        return;
      }
      if (envelope.msg.name === MSG.worker.RevokeBlobUrl) {
        const data = envelope.msg.data as { blob_url: string };
        URL.revokeObjectURL(data.blob_url);
      }
    }
  }

  private async onDownload(data: unknown): Promise<void> {
    const payload = data as { download_args: unknown };
    let plan: DownloadPlan;
    try {
      plan = decode(payload.download_args) as DownloadPlan;
    } catch (error) {
      this.post(MSG.worker.DownloadError, { download_id: "unknown", error: String(error) }, Channel.FromWorkerToService);
      return;
    }
    await this.execute(plan);
  }

  /** Carry out a plan and report how it ended. `relayed` is its file, when somebody else has fetched it. */
  private async execute(plan: DownloadPlan, relayed?: StagedTransfer): Promise<void> {
    const controller = new AbortController();
    this.active.set(plan.download_id, { controller, lastProgressAt: 0 });
    if (relayed === undefined) this.emitProgress(plan.download_id, { status: "downloading" });
    try {
      const outcome = await this.runPlan(plan, controller.signal, relayed);
      if (outcome.tag === "Ok") {
        this.emitProgress(plan.download_id, { status: "finalizing" });
        this.post(MSG.worker.DownloadResult, outcome.value, Channel.FromWorkerToService);
      } else {
        this.post(
          MSG.worker.DownloadError,
          { download_id: plan.download_id, error: outcome.error },
          Channel.FromWorkerToService,
        );
      }
    } catch (error) {
      this.post(
        MSG.worker.DownloadError,
        { download_id: plan.download_id, error: String(error) },
        Channel.FromWorkerToService,
      );
    } finally {
      this.active.delete(plan.download_id);
    }
  }

  /** Relay messages must run in arrival order (append then finish); they arrive on one channel. */
  private relayQueue: Promise<void> = Promise.resolve();

  private enqueueRelay(task: () => Promise<void>): void {
    this.relayQueue = this.relayQueue.then(task).catch((error) => {
      console.warn("[media-downloader] relay task failed", error);
    });
  }

  private async onRelayStart(raw: unknown): Promise<void> {
    const payload = raw as { download_args?: unknown };
    let plan: DownloadPlan;
    try {
      plan = decode(payload.download_args) as DownloadPlan;
    } catch (error) {
      this.post(MSG.worker.DownloadError, { download_id: "unknown", error: String(error) }, Channel.FromWorkerToService);
      return;
    }
    const refusal = isPageRelayEligible(plan)
      ? impossibleFormat(plan)
      : "page relay supports only single-source progressive downloads";
    if (refusal !== undefined) {
      this.post(MSG.worker.DownloadError, { download_id: plan.download_id, error: refusal }, Channel.FromWorkerToService);
      return;
    }
    try {
      const root = await this.deps.openRoot();
      if (!root) {
        this.post(MSG.worker.DownloadError, { download_id: plan.download_id, error: "staging unavailable" }, Channel.FromWorkerToService);
        return;
      }
      this.relay.set(plan.download_id, { plan, root, extension: expectedExtension(plan), bytes: 0 });
      this.emitProgress(plan.download_id, { status: "downloading", fetched_bytes_count: 0 });
    } catch (error) {
      this.post(
        MSG.worker.DownloadError,
        { download_id: plan.download_id, error: String(error) },
        Channel.FromWorkerToService,
      );
    }
  }

  private async onRelayChunk(raw: unknown): Promise<void> {
    const payload = raw as { download_id?: string; data?: unknown; total_bytes?: unknown };
    if (payload.download_id === undefined) return;
    const entry = this.relay.get(payload.download_id);
    if (!entry) return;
    const chunk = payload.data instanceof Uint8Array ? payload.data : new Uint8Array(payload.data as ArrayBufferLike);
    try {
      if (entry.staged === undefined) {
        const first = await stageFirstBytes(entry.root, payload.download_id, entry.extension, chunk);
        entry.staged = first.staged;
        entry.extension = first.extension;
      }
      await entry.staged.append(chunk);
      entry.bytes += chunk.byteLength;
      if (typeof payload.total_bytes === "number" && Number.isFinite(payload.total_bytes) && payload.total_bytes > 0) {
        entry.totalBytes = payload.total_bytes;
      }
      const percent = percentFromBytes(entry.bytes, entry.totalBytes, IN_PROGRESS_PERCENT_MAX);
      this.emitProgress(payload.download_id, {
        status: "downloading",
        fetched_bytes_count: entry.bytes,
        ...(percent === undefined ? {} : { percent: { is_known: true, value: percent } }),
      });
    } catch (error) {
      this.relay.delete(payload.download_id);
      await entry.staged?.abort().catch(() => undefined);
      this.post(
        MSG.worker.DownloadError,
        { download_id: payload.download_id, error: String(error) },
        Channel.FromWorkerToService,
      );
    }
  }

  private async onRelayEnd(raw: unknown): Promise<void> {
    const payload = raw as { download_id?: string };
    if (payload.download_id === undefined) return;
    const entry = this.relay.get(payload.download_id);
    if (!entry) return;
    this.relay.delete(payload.download_id);
    try {
      if (entry.totalBytes !== undefined && entry.bytes !== entry.totalBytes) {
        const detail = `relayed response ended at ${entry.bytes} of ${entry.totalBytes} bytes`;
        await entry.staged?.abort().catch(() => undefined);
        this.post(
          MSG.worker.DownloadError,
          { download_id: payload.download_id, error: detail },
          Channel.FromWorkerToService,
        );
        return;
      }
      if (entry.staged === undefined || entry.bytes < MIN_OUTPUT_BYTES) {
        const detail = `relayed response too small (${entry.bytes} bytes)`;
        console.warn("[media-downloader] relay too small", detail);
        await entry.staged?.abort().catch(() => undefined);
        this.post(
          MSG.worker.DownloadError,
          { download_id: payload.download_id, error: detail },
          Channel.FromWorkerToService,
        );
        return;
      }
      const finished = await entry.staged.finish();
      // Not waited for: a conversion can take minutes, and the queue also serves the other relays.
      void this.execute(entry.plan, { ...finished, extension: entry.extension, totalBytes: entry.bytes });
    } catch (error) {
      await entry.staged?.abort().catch(() => undefined);
      this.post(
        MSG.worker.DownloadError,
        { download_id: payload.download_id, error: String(error) },
        Channel.FromWorkerToService,
      );
    }
  }

  private async onRelayAbort(raw: unknown): Promise<void> {
    const payload = raw as { download_id?: string };
    if (payload.download_id === undefined) return;
    const entry = this.relay.get(payload.download_id);
    this.relay.delete(payload.download_id);
    await entry?.staged?.abort().catch(() => undefined);
    // It may have arrived already and be in conversion.
    this.active.get(payload.download_id)?.controller.abort();
    this.post(
      MSG.worker.DownloadError,
      { download_id: payload.download_id, error: "aborted" },
      Channel.FromWorkerToService,
    );
  }

  /** Fetch one whole track (bounded ranges for googlevideo-style URLs). */
  private async fetchSourceBytes(
    fetchImpl: FetchLike,
    url: URL,
    headers: Headers,
    signal?: AbortSignal,
    onProgress?: TrackProgress,
    captureOrigin = url.origin,
  ): Promise<Result<Uint8Array, string>> {
    const scopedHeaders = scopedHeadersFor(url.href, captureOrigin, headers);
    if (isRangeBoundCdn(url)) {
      const ranged = await fetchRanged(fetchImpl, url, scopedHeaders, {
        signal,
        redirect: "error",
        onBytes: (fetched, total) => onProgress?.(fetched, total),
        maxBytes: this.limits.maxTrackBytes,
      });
      if (ranged.tag === "Err") {
        return err(failureText(ranged.error));
      }
      return ok(ranged.value.bytes);
    }
    const fetched = await fetchBytes(
      fetchImpl,
      url.href,
      { headers: scopedHeaders },
      {
        signal,
        redirect: "error",
        maxBytes: this.limits.maxTrackBytes,
        onTotalSize: (total) => {
          onProgress?.(0, total);
        },
        onBytes: (fetchedBytes, total) => {
          onProgress?.(fetchedBytes, total ?? declaredSize(url));
        },
      },
    );
    if (fetched.tag === "Err") {
      return err(failureText(fetched.error));
    }
    return ok(fetched.value.bytes);
  }

  /** Revoke the blob URL and remove the OPFS entry of a staged intermediate. */
  private async cleanupStagedTransfer(
    root: OpfsRoot,
    staged: Pick<StagedTransfer, "filename" | "blobUrl">,
  ): Promise<void> {
    URL.revokeObjectURL(staged.blobUrl);
    await removeStagedFile(root, staged.filename).catch(() => undefined);
  }

  /**
   * Stream a direct response into OPFS and return the finished file.
   *
   * Conversions use the returned File as a WORKERFS input, so the whole source never has to sit in
   * memory (nor in FFmpeg's memory filesystem).
   */
  private async stageDirectTransfer(
    root: OpfsRoot,
    plan: DownloadPlan,
    headers: Headers,
    signal?: AbortSignal,
  ): Promise<Result<StagedTransfer, string>> {
    const fetchImpl = this.fetchFor(plan.download_id);
    let extension = expectedExtension(plan);
    let staged: StagedFile | undefined;
    let total = 0;
    const plannedSize = plan.size ?? plan.content_length;
    let totalSize = plannedSize !== undefined && Number.isFinite(plannedSize) && plannedSize > 0
      ? plannedSize
      : undefined;
    const downloadingProgress = (fetchedBytes: number): DownloadProgress => {
      const percent = percentFromBytes(fetchedBytes, totalSize);
      return {
        status: "downloading",
        fetched_bytes_count: fetchedBytes,
        ...(percent !== undefined ? { percent: { is_known: true, value: percent } } : {}),
      };
    };
    const onChunk = async (chunk: Uint8Array): Promise<void> => {
      if (staged === undefined) {
        ({ staged, extension } = await stageFirstBytes(root, plan.download_id, extension, chunk));
      }
      await staged.append(chunk);
      total += chunk.byteLength;
      this.emitProgress(plan.download_id, downloadingProgress(total));
    };
    const onTotalSize = (size: number): void => {
      totalSize = size;
    };
    const onWaiting = (waiting: WaitReason): void => {
      this.emitProgress(plan.download_id, { ...downloadingProgress(total), waiting });
    };
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== ""
        ? plan.headers_origin
        : plan.url.origin;
    const scopedHeaders = scopedHeadersFor(plan.url.href, captureOrigin, headers);
    try {
      if (isRangeBoundCdn(plan.url)) {
        const ranged = await fetchRanged(fetchImpl, plan.url, scopedHeaders, {
          signal,
          redirect: "error",
          onWaiting,
          onChunk,
          onBytes: (fetched) => {
            this.emitProgress(plan.download_id, downloadingProgress(fetched));
          },
        });
        if (ranged.tag === "Err") {
          if (staged !== undefined) await staged.abort().catch(() => undefined);
          return err(failureText(ranged.error, { prefix: "ranged " }));
        }
      } else {
        const directUrl = plan.url.href;
        const resumable = { signal, onChunk, onTotalSize, onWaiting };
        let fetched = await fetchResumable(fetchImpl, directUrl, { headers: scopedHeaders }, resumable);
        if (
          fetched.tag === "Err" &&
          total === 0 &&
          fetched.error.kind === "http" &&
          [400, 401, 403, 416].includes(fetched.error.status ?? 0)
        ) {
          console.info("[media-downloader] retrying direct request with Range: bytes=0-", directUrl);
          fetched = await fetchResumable(
            fetchImpl,
            directUrl,
            { headers: scopedHeaders, range: "bytes=0-" },
            resumable,
          );
        }
        if (fetched.tag === "Err") {
          if (staged !== undefined) await staged.abort().catch(() => undefined);
          return err(failureText(fetched.error, { address: directUrl }));
        }
      }
      if (total < MIN_OUTPUT_BYTES || staged === undefined) {
        if (staged !== undefined) await staged.abort().catch(() => undefined);
        return err(`direct response too small (${total} bytes)`);
      }
      const finished = await staged.finish();
      console.info("[media-downloader] direct transfer ok", total, "bytes", plan.url.href);
      return ok({ ...finished, extension, totalBytes: total });
    } catch (error) {
      if (staged !== undefined) await staged.abort().catch(() => undefined);
      return err(String(error));
    }
  }

  /**
   * Stream one adaptive track into OPFS; it becomes a WORKERFS input for the merge. `isUnderway`
   * tells that another track is there already, which a lost connection must not cost.
   */
  private async stageSourceTrack(
    fetchImpl: FetchLike,
    root: OpfsRoot,
    url: URL,
    headers: Headers,
    signal: AbortSignal | undefined,
    nameBase: string,
    onProgress?: TrackProgress,
    captureOrigin = url.origin,
    isUnderway = false,
  ): Promise<Result<StagedTransfer, string>> {
    const scopedHeaders = scopedHeadersFor(url.href, captureOrigin, headers);
    const extension = extensionForUrl(url) ?? "bin";
    let staged: StagedFile;
    try {
      staged = await createStagedFile(root, `${nameBase}.${extension}`);
    } catch (error) {
      return err(String(error));
    }
    let total = 0;
    let totalSize: number | undefined;
    const onWaiting = (reason: WaitReason): void => onProgress?.(total, totalSize, reason);
    const onChunk = async (chunk: Uint8Array): Promise<void> => {
      await staged.append(chunk);
      total += chunk.byteLength;
    };
    try {
      if (isRangeBoundCdn(url)) {
        const ranged = await fetchRanged(fetchImpl, url, scopedHeaders, {
          signal,
          redirect: "error",
          isUnderway,
          onWaiting,
          onChunk,
          onBytes: (fetched, reportedTotal) => {
            totalSize = reportedTotal;
            onProgress?.(fetched, totalSize);
          },
        });
        if (ranged.tag === "Err") {
          await staged.abort();
          return err(failureText(ranged.error, { prefix: "ranged " }));
        }
      } else {
        const fetched = await fetchResumable(
          fetchImpl,
          url.href,
          { headers: scopedHeaders },
          {
            signal,
            isUnderway,
            onWaiting,
            onChunk: async (chunk) => {
              await onChunk(chunk);
              onProgress?.(total, totalSize);
            },
            onTotalSize: (reportedTotal) => {
              totalSize = reportedTotal;
            },
          },
        );
        if (fetched.tag === "Err") {
          await staged.abort();
          return err(failureText(fetched.error));
        }
      }
      const finished = await staged.finish();
      return ok({ ...finished, extension, totalBytes: total });
    } catch (error) {
      await staged.abort().catch(() => undefined);
      return err(String(error));
    }
  }

  /**
   * Merge two fragmented fMP4 tracks straight into a staged file.
   *
   * The muxer writes init boxes, patched `moof` boxes and `mdat` payloads to the sink as it goes,
   * so the merged file is never held in memory (nor copied fragment by fragment) — only the two
   * inputs and the current fragment header are resident.
   */
  private async muxStagedTracks(
    root: OpfsRoot,
    plan: DownloadPlan,
    video: Uint8Array,
    audio: Uint8Array,
  ): Promise<Result<StagedTransfer, string>> {
    const staged = await createStagedFile(root, `${plan.download_id}.mp4`);
    try {
      const written = await muxFragmentedMp4ToSink(video, audio, { write: (chunk) => staged.append(chunk) });
      if (written === undefined) {
        await staged.abort();
        return err("audio/video muxing: inputs are not fragmented MP4");
      }
      if (written < MIN_OUTPUT_BYTES) {
        await staged.abort();
        return err(`muxed output too small (${written} bytes)`);
      }
      const finished = await staged.finish();
      return ok({ ...finished, extension: "mp4", totalBytes: written });
    } catch (error) {
      await staged.abort().catch(() => undefined);
      return err(String(error));
    }
  }

  /** Result describing a finished staged output. */
  private stagedOutcome(plan: DownloadPlan, staged: StagedTransfer, extension: string): TransferOutcome {
    this.emitProgress(plan.download_id, { status: "finalizing", fetched_bytes_count: staged.totalBytes });
    return {
      download_id: plan.download_id,
      internal_filename: staged.filename,
      internal_bloburl: staged.blobUrl,
      output_extension: extension,
      ending_reason: { user_abort: false, e4XX_5XX_failure: false, percentage_incomplete: false, other_failure: false },
    } as TransferOutcome;
  }

  /**
   * Run an ffmpeg job whose output streams into OPFS, falling back to a memory run. The plan id
   * marks the job's ownership window: while it runs, runner log lines are progress for that plan.
   */
  private async runFfmpegStaged(
    job: FfmpegJob,
    root: OpfsRoot,
    filename: string,
    extension: string,
    planId: string,
    signal: AbortSignal | undefined,
  ): Promise<Result<StagedTransfer, string>> {
    return this.enqueueFfmpeg(async () => {
      this.activeFfmpegPlanId = planId;
      try {
        return await this.runStagedJob({ ...job, signal }, root, filename, extension);
      } catch (error) {
        // Whatever stopped the job, its half-written output is of no use to anyone.
        await removeAbandonedFile(root, filename).catch(() => undefined);
        // Report a failed job as a result: callers decide between a retry and an error by looking
        // at it, and a rejection skipped the merge's re-encoding fallback entirely.
        if (error instanceof FfmpegAbortedError) return err("user_abort");
        return err(error instanceof Error ? error.message : String(error));
      } finally {
        if (this.activeFfmpegPlanId === planId) this.activeFfmpegPlanId = undefined;
      }
    }, signal);
  }

  /** Body of a staged ffmpeg run; caller owns the active-plan marker. */
  private async runStagedJob(
    job: FfmpegJob,
    root: OpfsRoot,
    filename: string,
    extension: string,
  ): Promise<Result<StagedTransfer, string>> {
    const ffmpeg = this.deps.ffmpeg;
    if (ffmpeg === undefined) return err("ffmpeg unavailable");
    if (ffmpeg.runToStaging !== undefined) {
      try {
        await ffmpeg.runToStaging(job, { root, directory: STAGING_DIRECTORY, filename });
        const staged = await openStagedFile(root, filename);
        return ok({ ...staged, extension, totalBytes: staged.file.size });
      } catch (error) {
        if (error instanceof FfmpegInputTooLargeError || error instanceof FfmpegOutputTooLargeError) {
          return err(error.message);
        }
        if (!(error instanceof FfmpegStagingUnavailableError)) throw error;
        // Staging unavailable: fall through to the legacy memory path below.
      }
    }
    const result = await this.runFfmpegDirect(job);
    if (result.tag === "Err") return result;
    const staged = await createStagedFile(root, filename);
    try {
      await staged.append(result.value);
      const finished = await staged.finish();
      return ok({ ...finished, extension, totalBytes: result.value.byteLength });
    } catch (error) {
      await staged.abort();
      return err(String(error));
    }
  }

  /** Run an ffmpeg job, turning the byte-input budget into a normal download error. */
  private runFfmpeg(
    job: FfmpegJob,
    signal: AbortSignal | undefined,
  ): Promise<Result<Uint8Array, string>> {
    return this.enqueueFfmpeg(() => this.runFfmpegDirect({ ...job, signal }), signal);
  }

  /** Run jobs one at a time. A cancelled download does not wait for the jobs ahead of it. */
  private enqueueFfmpeg<T>(
    task: () => Promise<Result<T, string>>,
    signal: AbortSignal | undefined,
  ): Promise<Result<T, string>> {
    const result = this.ffmpegTail.then(() => (signal?.aborted ? err("user_abort") : task()));
    this.ffmpegTail = result.then(() => undefined, () => undefined);
    if (signal === undefined) return result;
    return new Promise((resolve, reject) => {
      const onAbort = (): void => resolve(err("user_abort"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      result
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  /** Playing time and extra streams of a staged file, neither of which a plan knows. */
  private async inspect(file: File, signal: AbortSignal | undefined): Promise<MediaFacts | undefined> {
    const facts = await this.enqueueFfmpeg(async () => ok(await this.deps.ffmpeg?.inspect?.(file)), signal);
    return facts.tag === "Ok" ? facts.value : undefined;
  }

  private async runFfmpegDirect(job: FfmpegJob): Promise<Result<Uint8Array, string>> {
    const ffmpeg = this.deps.ffmpeg;
    if (ffmpeg === undefined) return err("ffmpeg unavailable");
    try {
      return ok(await ffmpeg.run(job));
    } catch (error) {
      if (error instanceof FfmpegInputTooLargeError || error instanceof FfmpegOutputTooLargeError) {
        return err(error.message);
      }
      if (error instanceof FfmpegAbortedError) return err("user_abort");
      throw error;
    }
  }

  /** Execute one plan into a staged file and a blob URL. `relayed` is its file if that is there already. */
  async runPlan(
    plan: DownloadPlan,
    signal?: AbortSignal,
    relayed?: StagedTransfer,
  ): Promise<Result<TransferOutcome, string>> {
    const context: TransferContext = {
      relayed,
      gaps: [],
      // The service sees to the addresses of the plan by itself.
      dressed: new Set([plan.url, plan.url_audio].flatMap((url) => url?.origin ?? [])),
    };
    if (isHlsStrategy(plan.strategy) && plan.url_audio === undefined) {
      const resolved = await this.resolveHlsPlan(plan, signal);
      if (resolved.tag === "Err") return resolved;
      ({ plan, playlist: context.playlist } = resolved.value);
    }
    const result = await this.transferPlan(plan, signal, context);
    const incomplete = mergeGaps(context.gaps);
    return result.tag === "Ok" && incomplete.length > 0
      ? ok({ ...result.value, incomplete })
      : result;
  }

  /**
   * Resolve an HLS URL that planning could not.
   *
   * A host can refuse the early manifest request and still answer the download (hotlink
   * protection, page-only CDNs), and the alternative "HLS" source of a direct item is never
   * resolved at all. Such a plan points at the master playlist, so its rendition - and the audio
   * track that belongs to it - is chosen here. Taking just the first video playlist saved a silent
   * file and ignored the quality the user picked.
   */
  private async resolveHlsPlan(
    plan: DownloadPlan,
    signal: AbortSignal | undefined,
  ): Promise<Result<{ plan: DownloadPlan; playlist?: PlaylistText }, string>> {
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== ""
        ? plan.headers_origin
        : plan.url.origin;
    const playlist = await this.fetchPlaylistText(
      plan.download_id,
      plan.url,
      captureOrigin,
      headersForPlan(plan.headers),
      signal,
    );
    if (playlist.tag === "Err") return playlist;
    const parsed = parsePlaylist(playlist.value.text, playlist.value.url);
    if (parsed.kind !== "master") return ok({ plan, playlist: playlist.value });
    const variant =
      parsed.variants[
        closestHeightIndex(
          parsed.variants.map((candidate) => candidate.resolution?.height),
          plan.preferred_height,
        )
      ];
    if (variant === undefined) return err("empty master playlist");
    const audio = selectAudioRendition(
      parsed.audioRenditions.filter((candidate) => candidate.group === variant.audioGroup),
      plan.audio_preference ?? { strategy: "original", languages: [] },
    )?.uri;
    // The captured headers belong to the master's origin, whatever host its renditions live on.
    const resolved: DownloadPlan = { ...plan, headers_origin: captureOrigin, url: variant.uri };
    if (plan.strategy === TransferStrategy.HlsAudioOnly) {
      return ok({ plan: { ...resolved, url: audio ?? variant.uri } });
    }
    return ok({
      plan:
        audio === undefined
          ? resolved
          : { ...resolved, url_audio: audio, strategy: TransferStrategy.HlsAudioVideoTwoSources },
    });
  }

  private async transferPlan(
    plan: DownloadPlan,
    signal: AbortSignal | undefined,
    context: TransferContext,
  ): Promise<Result<TransferOutcome, string>> {
    const impossible = impossibleFormat(plan);
    if (impossible !== undefined) return err(impossible);
    const root = await this.deps.openRoot();
    if (!root) return err("staging unavailable");
    const headers = headersForPlan(plan.headers);
    const fetchImpl = this.fetchFor(plan.download_id);
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== ""
        ? plan.headers_origin
        : plan.url.origin;

    if (plan.strategy.startsWith("mpd_")) {
      return err("DASH downloads require segment resolution, which is not supported yet");
    }

    let bytes = new Uint8Array();
    // Produced (source) extension; plan.extension is the *requested* target and may differ.
    let extension = expectedExtension(plan);
    let duration: number | undefined = typeof plan.duration === "number" ? plan.duration : undefined;
    /** Staged source kept for the conversion step below instead of being saved as-is. */
    let conversionInput: ConversionInput | undefined;
    /** Requested output container, derived from output_format or the plan's target muxer. */
    let desiredFormat: string | undefined;

    if (plan.url_audio) {
      const fetchedSources = [0, 0];
      const totalSources = [
        plan.content_length ?? plan.size ?? declaredSize(plan.url),
        plan.audio_content_length ?? declaredSize(plan.url_audio),
      ];
      const reportSourceProgress = (
        sourceIndex: number,
        activeSources: readonly number[] = [0, 1],
      ): TrackProgress =>
        (fetched, total, waiting) => {
          fetchedSources[sourceIndex] = fetched;
          if (total !== undefined) totalSources[sourceIndex] = total;
          const fetchedBytes = activeSources.reduce((sum, index) => sum + fetchedSources[index]!, 0);
          const totalBytes = activeSources.every((index) => totalSources[index] !== undefined)
            ? activeSources.reduce((sum, index) => sum + totalSources[index]!, 0)
            : undefined;
          const percent = percentFromBytes(fetchedBytes, totalBytes, IN_PROGRESS_PERCENT_MAX);
          this.emitProgress(plan.download_id, {
            status: "downloading",
            fetched_bytes_count: fetchedBytes,
            ...(percent === undefined ? {} : { percent: { is_known: true, value: percent } }),
            ...(waiting === undefined ? {} : { waiting }),
          });
        };
      const ffmpeg = this.deps.ffmpeg;
      if (!isHlsStrategy(plan.strategy)) {
        // Direct adaptive tracks (YouTube and similar): stream both tracks to OPFS, then merge
        // the mounted files. Byte arrays are copied through MEMFS and need roughly three times
        // their size in memory, so staging is what lets large renditions merge at all.
        const target = plan.extension || "mp4";
        if (ffmpeg === undefined) {
          if (target === "mp3") return err("ffmpeg unavailable: audio extraction unsupported");
          // No FFmpeg: fetch both tracks and merge them into a staged file with the in-memory
          // fMP4 muxer (fragmented MP4 inputs only); the merged file is never buffered whole.
          const videoBytes = await this.fetchSourceBytes(fetchImpl, plan.url, headers, signal, reportSourceProgress(0), captureOrigin);
          if (videoBytes.tag === "Err") return videoBytes;
          const audioBytes = await this.fetchSourceBytes(fetchImpl, plan.url_audio, headers, signal, reportSourceProgress(1), captureOrigin);
          if (audioBytes.tag === "Err") return audioBytes;
          const muxed = await this.muxStagedTracks(root, plan, videoBytes.value, audioBytes.value);
          if (muxed.tag === "Err") return muxed;
          const requested = plan.output_format;
          if (requested !== undefined && requested !== "mp4") {
            await this.cleanupStagedTransfer(root, muxed.value);
            return err(`ffmpeg unavailable: cannot convert mp4 to ${requested}`);
          }
          console.info("[media-downloader] muxed adaptive tracks", muxed.value.totalBytes, "bytes");
          return ok(this.stagedOutcome(plan, muxed.value, "mp4"));
        } else if (target === "mp3") {
          const audioStaged = await this.stageSourceTrack(
            fetchImpl,
            root,
            plan.url_audio,
            headers,
            signal,
            `${plan.download_id}-audio`,
            reportSourceProgress(1, [1]),
            captureOrigin,
          );
          if (audioStaged.tag === "Err") return audioStaged;
          try {
            if (audioStaged.value.totalBytes < MIN_OUTPUT_BYTES) {
              return err(`audio track too small (${audioStaged.value.totalBytes} bytes)`);
            }
            this.emitProgress(plan.download_id, { status: "finalizing" });
            const extracted = await this.runFfmpegStaged(
              {
                inputs: [{ name: audioStaged.value.filename, file: audioStaged.value.file }],
                args: mp3Args(audioStaged.value.filename, "out.mp3"),
                outputName: "out.mp3",
              },
              root,
              `${plan.download_id}.mp3`,
              "mp3",
              plan.download_id,
              signal,
            );
            if (extracted.tag === "Err") return extracted;
            console.info("[media-downloader] ffmpeg extracted mp3", extracted.value.totalBytes, "bytes");
            return ok(this.stagedOutcome(plan, extracted.value, "mp3"));
          } finally {
            await this.cleanupStagedTransfer(root, audioStaged.value);
          }
        } else {
          const videoStaged = await this.stageSourceTrack(
            fetchImpl,
            root,
            plan.url,
            headers,
            signal,
            `${plan.download_id}-video`,
            reportSourceProgress(0),
            captureOrigin,
          );
          if (videoStaged.tag === "Err") return videoStaged;
          const audioStaged = await this.stageSourceTrack(
            fetchImpl,
            root,
            plan.url_audio,
            headers,
            signal,
            `${plan.download_id}-audio`,
            reportSourceProgress(1),
            captureOrigin,
            true,
          );
          if (audioStaged.tag === "Err") {
            await this.cleanupStagedTransfer(root, videoStaged.value);
            return audioStaged;
          }
          try {
            const container = target === "webm" ? "webm" : target === "mkv" ? "mkv" : "mp4";
            const sourceIsWebm = (plan.source_demuxer ?? "") === "webm";
            if (container === "webm" && !sourceIsWebm) {
              return err("WebM output needs a WEBM quality; choose a WEBM rendition or keep Auto");
            }
            const outputName = `out.${container}`;
            const runMerge = (transcode: boolean): Promise<Result<StagedTransfer, string>> => {
              const args = mergeArgs(
                videoStaged.value.filename,
                audioStaged.value.filename,
                outputName,
                container,
                transcode,
              );
              console.info(
                "[media-downloader] ffmpeg merge",
                container,
                "video",
                videoStaged.value.totalBytes,
                "audio",
                audioStaged.value.totalBytes,
                args.join(" "),
              );
              return this.runFfmpegStaged(
                {
                  inputs: [
                    { name: videoStaged.value.filename, file: videoStaged.value.file },
                    { name: audioStaged.value.filename, file: audioStaged.value.file },
                  ],
                  args,
                  outputName,
                  expectedOutputBytes: videoStaged.value.totalBytes + audioStaged.value.totalBytes,
                },
                root,
                `${plan.download_id}.${container}`,
                container,
                plan.download_id,
                signal,
              );
            };
            this.emitProgress(plan.download_id, { status: "finalizing" });
            let mergedStaged: StagedTransfer;
            if (container === "webm") {
              // Builder sends mixed WebM/AAC pairs to MKV; a WebM plan here should already be
              // VP8/VP9 + Opus/Vorbis, so copy both streams and never invoke libopus.
              const merged = await runMerge(false);
              if (merged.tag === "Err") {
                return err(`WebM mux failed; keep Auto to copy mixed audio into MKV: ${merged.error}`);
              }
              mergedStaged = merged.value;
            } else {
              const copied = await runMerge(false);
              if (copied.tag === "Ok") {
                mergedStaged = copied.value;
              } else {
                // Copy can fail for mixed codec families; one transcode retry is cheaper than failing.
                if (copied.error === "user_abort") return copied;
                if (container === "mkv") return err(`ffmpeg merge failed: ${copied.error}`);
                duration ??= (await this.inspect(videoStaged.value.file, signal))?.duration;
                if (duration === undefined || duration > MAX_TRANSCODE_SECONDS) {
                  return err(`ffmpeg merge failed and transcoding is limited to 3-minute clips: ${copied.error}`);
                }
                const transcoded = await runMerge(true);
                if (transcoded.tag === "Err") return transcoded;
                mergedStaged = transcoded.value;
              }
            }
            console.info("[media-downloader] ffmpeg merged tracks", mergedStaged.totalBytes, "bytes", container);
            if (plan.output_format !== undefined && plan.output_format !== container) {
              conversionInput = {
                name: mergedStaged.filename,
                file: mergedStaged.file,
                filename: mergedStaged.filename,
                blobUrl: mergedStaged.blobUrl,
                totalBytes: mergedStaged.totalBytes,
                cleanup: () => this.cleanupStagedTransfer(root, mergedStaged),
              };
              extension = container;
            } else {
              return ok(this.stagedOutcome(plan, mergedStaged, container));
            }
          } finally {
            await this.cleanupStagedTransfer(root, videoStaged.value);
            await this.cleanupStagedTransfer(root, audioStaged.value);
          }
        }
      } else if (ffmpeg === undefined) {
        // No FFmpeg: assemble both playlists and merge the assembled tracks straight into a staged
        // file, so only the two tracks are resident instead of the merged output as well.
        const videoAssembled = await this.assembleHls(plan, headers, signal, context);
        if (videoAssembled.tag === "Err") return videoAssembled;
        const audioPlan = { ...plan, url: plan.url_audio };
        const audioAssembled = await this.assembleHls(audioPlan, headers, signal, context);
        if (audioAssembled.tag === "Err") return audioAssembled;
        const muxed = await this.muxStagedTracks(
          root,
          plan,
          videoAssembled.value.bytes,
          audioAssembled.value.bytes,
        );
        if (muxed.tag === "Err") return muxed;
        const requested = plan.output_format;
        if (requested !== undefined && requested !== "mp4") {
          await this.cleanupStagedTransfer(root, muxed.value);
          return err(`ffmpeg unavailable: cannot convert mp4 to ${requested}`);
        }
        duration = videoAssembled.value.duration ?? duration;
        console.info("[media-downloader] muxed audio+video", muxed.value.totalBytes, "bytes");
        return ok(this.stagedOutcome(plan, muxed.value, "mp4"));
      } else {
        // HLS with a separate audio rendition: stream both playlists into OPFS, then merge the
        // staged files instead of buffering the complete video and audio first.
        const streamBase = { root, downloadId: plan.download_id };
        const videoAssembled = await this.assembleHls(plan, headers, signal, context, {
          ...streamBase,
          suffix: "-video",
          share: { fromPercent: 0, toPercent: VIDEO_PERCENT, bytesBefore: 0 },
        });
        if (videoAssembled.tag === "Err") return videoAssembled;
        const audioPlan = { ...plan, url: plan.url_audio };
        const audioAssembled = await this.assembleHls(audioPlan, headers, signal, context, {
          ...streamBase,
          suffix: "-audio",
          share: { fromPercent: VIDEO_PERCENT, toPercent: 100, bytesBefore: videoAssembled.value.totalBytes },
        });
        if (audioAssembled.tag === "Err") {
          await videoAssembled.value.staged?.abort();
          return audioAssembled;
        }
        const videoStaged = videoAssembled.value.staged;
        const audioStaged = audioAssembled.value.staged;
        if (videoStaged === undefined || audioStaged === undefined) {
          await videoStaged?.abort();
          await audioStaged?.abort();
          return err("staging unavailable");
        }
        const videoFinished = await videoStaged.finish();
        let audioFinished;
        try {
          audioFinished = await audioStaged.finish();
        } catch (error) {
          await this.cleanupStagedTransfer(root, videoFinished);
          return err(String(error));
        }
        try {
          const container = plan.extension === "webm" ? "webm" : plan.extension === "mkv" ? "mkv" : "mp4";
          const sourceDemuxer = plan.source_demuxer ?? videoAssembled.value.extension;
          if (container === "webm" && sourceDemuxer !== "webm") {
            return err("WebM output needs a WEBM HLS rendition; choose a WEBM quality or keep Auto");
          }
          const outputName = `out.${container}`;
          this.emitProgress(plan.download_id, { status: "finalizing" });
          // A merge takes one video and one audio track; anything else in the video is left behind.
          const facts = await this.inspect(videoFinished.file, signal);
          const merged = await this.runFfmpegStaged(
            {
              inputs: [
                { name: videoFinished.filename, file: videoFinished.file },
                { name: audioFinished.filename, file: audioFinished.file },
              ],
              args: mergeArgs(videoFinished.filename, audioFinished.filename, outputName, container, false),
              outputName,
              expectedOutputBytes: videoAssembled.value.totalBytes + audioAssembled.value.totalBytes,
            },
            root,
            `${plan.download_id}.${container}`,
            container,
            plan.download_id,
            signal,
          );
          if (merged.tag === "Err") return merged;
          console.info("[media-downloader] ffmpeg merged HLS tracks", merged.value.totalBytes, "bytes", container);
          noteOmitted(context, facts);
          const targetFormat = plan.output_format ?? (plan.muxer === "mp3" ? "mp3" : container);
          if (targetFormat !== container) {
            desiredFormat = targetFormat;
            conversionInput = {
              name: merged.value.filename,
              file: merged.value.file,
              filename: merged.value.filename,
              blobUrl: merged.value.blobUrl,
              totalBytes: merged.value.totalBytes,
              cleanup: () => this.cleanupStagedTransfer(root, merged.value),
            };
            extension = container;
          } else {
            return ok(this.stagedOutcome(plan, merged.value, container));
          }
        } finally {
          await this.cleanupStagedTransfer(root, videoFinished);
          await this.cleanupStagedTransfer(root, audioFinished);
        }
        duration = videoAssembled.value.duration ?? duration;
      }
    } else if (isHlsStrategy(plan.strategy)) {
      // Always stage the assembled playlist: plain saves hand the file on untouched, and the
      // conversion/remux paths read a WORKERFS-mounted File instead of buffering the media.
      const assembled = await this.assembleHls(plan, headers, signal, context, {
        root,
        downloadId: plan.download_id,
      });
      if (assembled.tag === "Err") return assembled;
      duration = assembled.value.duration ?? duration;
      extension = assembled.value.extension;
      const staged = assembled.value.staged;
      const requestedFormat =
        plan.output_format ??
        (plan.muxer === "mp3"
          ? "mp3"
          : extension === "m2ts"
            ? plan.muxer === "mkv" ? "mkv" : undefined
            : plan.muxer || extension);
      desiredFormat = requestedFormat;
      const shouldRemux = extension === "m2ts" && requestedFormat === "mp4";
      const needsConversion = requestedFormat !== undefined && extension !== requestedFormat;
      if (shouldRemux && this.deps.ffmpeg === undefined) {
        await staged?.abort();
        return err("MP4 conversion requires FFmpeg. Choose M2TS to keep the original stream.");
      }
      const finished = staged !== undefined ? await staged.finish() : undefined;
      if (finished !== undefined && !shouldRemux && !needsConversion) {
        this.emitProgress(plan.download_id, {
          status: "finalizing",
          fetched_bytes_count: assembled.value.totalBytes,
        });
        return ok({
          download_id: plan.download_id,
          internal_filename: finished.filename,
          internal_bloburl: finished.blobUrl,
          output_extension: extension,
          ending_reason: {
            user_abort: false,
            e4XX_5XX_failure: false,
            percentage_incomplete: false,
            other_failure: false,
          },
        } as TransferOutcome);
      }
      if (shouldRemux) {
        if (finished === undefined) bytes = assembled.value.bytes;
        try {
          // The subtitles of a transport stream are pictures or teletext, which MP4 cannot hold.
          const facts = finished === undefined ? undefined : await this.inspect(finished.file, signal);
          const inputName = finished !== undefined ? finished.filename : "input.m2ts";
          const remuxed = await this.runFfmpegStaged(
            {
              inputs: [finished !== undefined ? { name: inputName, file: finished.file } : { name: inputName, bytes }],
              args: remuxTsArgs(inputName, "output.mp4"),
              outputName: "output.mp4",
              expectedOutputBytes: finished !== undefined ? assembled.value.totalBytes : bytes.byteLength,
            },
            root,
            `${plan.download_id}.mp4`,
            "mp4",
            plan.download_id,
            signal,
          );
          if (remuxed.tag === "Err") throw new Error(remuxed.error);
          if (remuxed.value.totalBytes < MIN_OUTPUT_BYTES) throw new Error("FFmpeg produced an empty MP4");
          console.info("[media-downloader] remuxed HLS TS to mp4", remuxed.value.totalBytes, "bytes");
          noteOmitted(context, facts);
          return ok(this.stagedOutcome(plan, remuxed.value, "mp4"));
        } catch (error) {
          return err(`MP4 remux failed: ${String(error)}`);
        } finally {
          if (finished !== undefined) await this.cleanupStagedTransfer(root, finished);
        }
      } else if (needsConversion && finished !== undefined) {
        // Keep the staged File for the conversion step; it is cleaned up after the job.
        conversionInput = {
          name: finished.filename,
          file: finished.file,
          filename: finished.filename,
          blobUrl: finished.blobUrl,
          totalBytes: assembled.value.totalBytes,
          cleanup: () => this.cleanupStagedTransfer(root, finished),
        };
      } else {
        if (finished !== undefined) await this.cleanupStagedTransfer(root, finished);
        bytes = assembled.value.bytes;
      }
    } else {
      const targetFormat = plan.output_format ?? plan.muxer ?? plan.extension;
      desiredFormat = targetFormat;
      const needsNoConversion =
        isSavedAsIs(plan) || (plan.output_format === undefined && targetFormat === extension);
      // The file is staged either way. A conversion hands it to FFmpeg as a mounted File, so the whole
      // download never has to sit in memory as a byte array.
      const staged =
        context.relayed === undefined
          ? await this.stageDirectTransfer(root, plan, headers, signal)
          : ok(context.relayed);
      if (staged.tag === "Err") return staged;
      extension = staged.value.extension;
      // With a requested format it is the sniffed container that counts: the server may have called an
      // AAC file "mp3", and the user would get that instead of an MP3.
      if (needsNoConversion || targetFormat === extension) {
        return ok(this.stagedOutcome(plan, staged.value, extension));
      }
      conversionInput = {
        name: staged.value.filename,
        file: staged.value.file,
        filename: staged.value.filename,
        blobUrl: staged.value.blobUrl,
        totalBytes: staged.value.totalBytes,
        cleanup: () => this.cleanupStagedTransfer(root, staged.value),
      };
    }

    const requestedFormat = desiredFormat ?? plan.output_format;
    if (requestedFormat !== undefined && extension !== requestedFormat) {
      const ffmpeg = this.deps.ffmpeg;
      if (ffmpeg === undefined) {
        await conversionInput?.cleanup();
        return err(`ffmpeg unavailable: cannot convert ${extension} to ${requestedFormat}`);
      }
      const inputName = conversionInput?.name ?? `input.${extension.length > 0 ? extension : "bin"}`;
      const outputName = `output.${requestedFormat}`;
      const inputs = conversionInput !== undefined
        ? [{ name: inputName, file: conversionInput.file }]
        : [{ name: inputName, bytes }];
      this.emitProgress(plan.download_id, { status: "finalizing" });
      try {
        if (requestedFormat === "mp3") {
          if (conversionInput !== undefined) {
            const converted = await this.runFfmpegStaged(
              { inputs, args: mp3Args(inputName, outputName), outputName },
              root,
              `${plan.download_id}.${requestedFormat}`,
              requestedFormat,
              plan.download_id,
              signal,
            );
            if (converted.tag === "Err") return converted;
            console.info("[media-downloader] ffmpeg converted output", converted.value.totalBytes, "bytes", requestedFormat);
            return ok(this.stagedOutcome(plan, converted.value, requestedFormat));
          }
          const converted = await this.runFfmpeg(
            { inputs, args: mp3Args(inputName, outputName), outputName },
            signal,
          );
          if (converted.tag === "Err") return converted;
          bytes = converted.value;
        } else {
          const sourceIsWebm = (plan.source_demuxer ?? extension) === "webm";
          if (requestedFormat === "webm" && !sourceIsWebm) {
            return err("WebM output needs a WEBM source; choose a WEBM quality or keep Auto");
          }
          const targetContainer = requestedFormat as "mp4" | "mkv" | "webm";
          // Re-encoding makes the most compatible MP4 but runs far slower than real time here, so
          // it is reserved for clips known to be short. Direct files carry no duration in the
          // plan; ask FFmpeg instead of assuming zero, which let hours of video into the encoder.
          const intoMp4 = requestedFormat === "mp4" && extension !== "mp4";
          const facts =
            conversionInput === undefined ? undefined : await this.inspect(conversionInput.file, signal);
          duration ??= facts?.duration;
          const isShort = duration !== undefined && duration <= MAX_TRANSCODE_SECONDS;
          const friendly = MP4_FRIENDLY_SOURCES.has(extension);
          /** Whether to re-encode, in the order to try. */
          const attempts = !intoMp4 ? [false] : friendly ? (isShort ? [false, true] : [false]) : [isShort];
          const transcode = attempts[0] ?? false;
          if (conversionInput !== undefined) {
            const extraModes: ExtraStreams[] =
              facts !== undefined && !facts.subtitles && !facts.attachments
                ? ["drop"]
                : targetContainer === "mp4"
                  ? ["convert", "drop"]
                  : ["copy", "convert", "drop"];
            let converted: Result<StagedTransfer, string> = err("nothing was converted");
            for (const [reencode, extras] of attempts.flatMap((mode) =>
              extraModes.map((extra) => [mode, extra] as const),
            )) {
              converted = await this.runFfmpegStaged(
                {
                  inputs,
                  args: convertArgs(inputName, outputName, targetContainer, reencode, extras),
                  outputName,
                },
                root,
                `${plan.download_id}.${requestedFormat}`,
                requestedFormat,
                plan.download_id,
                signal,
              );
              if (converted.tag === "Ok") {
                noteOmitted(context, facts, keptExtras(targetContainer, extras));
                // Without knowing the streams: it only worked once they were left out.
                if (facts === undefined && extras === "drop") {
                  context.gaps.push({ kind: "dropped_streams", streams: [] });
                }
              }
              if (converted.tag === "Ok" || converted.error === "user_abort") break;
            }
            if (converted.tag === "Err" && intoMp4 && !isShort && converted.error !== "user_abort") {
              return err(
                `This ${extension.toUpperCase()} file cannot be repackaged as MP4, and re-encoding is limited ` +
                  "to 3-minute clips in the browser. Choose MKV or Auto to keep the original streams.",
              );
            }
            if (converted.tag === "Err") return converted;
            console.info("[media-downloader] ffmpeg converted output", converted.value.totalBytes, "bytes", requestedFormat);
            return ok(this.stagedOutcome(plan, converted.value, requestedFormat));
          }
          const converted = await this.runFfmpeg(
            { inputs, args: convertArgs(inputName, outputName, targetContainer, transcode), outputName },
            signal,
          );
          if (converted.tag === "Err") return converted;
          bytes = converted.value;
        }
      } finally {
        await conversionInput?.cleanup();
        conversionInput = undefined;
      }
      extension = requestedFormat;
      console.info("[media-downloader] ffmpeg converted output", bytes.byteLength, "bytes", extension);
    }
    if (bytes.byteLength < MIN_OUTPUT_BYTES) {
      return err(`output too small (${bytes.byteLength} bytes)`);
    }
    // Never name a video .txt/.html because a CDN mislabelled it. For Auto keep the sniffed
    // container; explicit output formats keep their requested extension when it is media.
    const normalizedExtension = normalizeMediaOutputExtension(
      extension,
      bytes,
      plan.output_format === undefined,
    );
    if (normalizedExtension !== extension) {
      console.info("[media-downloader] corrected output extension", extension, "->", normalizedExtension);
    }
    extension = normalizedExtension;
    const staged = await createStagedFile(root, `${plan.download_id}.${extension}`);
    try {
      await staged.append(bytes);
      const finished = await staged.finish();
      this.emitProgress(plan.download_id, {
        status: "finalizing",
        fetched_bytes_count: bytes.byteLength,
      });
      return ok({
        // The result must carry the download id so the service can correlate concurrent transfers
        // (proven: the original correlates `download_result` by `download_id`).
        download_id: plan.download_id,
        internal_filename: finished.filename,
        internal_bloburl: finished.blobUrl,
        output_extension: extension,
        ending_reason: { user_abort: false, e4XX_5XX_failure: false, percentage_incomplete: false, other_failure: false },
      } as TransferOutcome);
    } catch (error) {
      await staged.abort();
      return err(String(error));
    }
  }

  private async assembleHls(
    plan: DownloadPlan,
    headers: Headers,
    signal: AbortSignal | undefined,
    context: TransferContext,
    stream?: { root: OpfsRoot; downloadId: string; suffix?: string; share?: TrackShare },
  ): Promise<Result<{
    bytes: Uint8Array;
    extension: string;
    duration?: number;
    staged?: StagedFile;
    totalBytes: number;
  }, string>> {
    // Credentials were captured for the URL that produced this plan (or for its master). Playlist
    // URLs resolved from that manifest may only replay them to the same origin, and a plan URL
    // that came from a master is itself manifest-resolved, so it obeys the same gate.
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== ""
        ? plan.headers_origin
        : plan.url.origin;
    const known = context.playlist;
    // The playlist text read while resolving the plan belongs to the first assembly only.
    context.playlist = undefined;
    const { fromPercent, toPercent, bytesBefore } = stream?.share ?? { fromPercent: 0, toPercent: 100, bytesBefore: 0 };
    let fetchedBytes = 0;
    const reportWaiting = (waiting: WaitReason): void => {
      this.emitProgress(plan.download_id, {
        status: "downloading",
        fetched_bytes_count: bytesBefore + fetchedBytes,
        waiting,
      });
    };
    if (known === undefined) await this.dress(plan.download_id, context, [plan.url.href], signal);
    const playlistResult =
      known !== undefined
        ? ok(known)
        : await this.fetchPlaylistText(plan.download_id, plan.url, captureOrigin, headers, signal, {
            context,
            onWaiting: reportWaiting,
          });
    if (playlistResult.tag === "Err") {
      // fetchPlaylistText now returns "user_abort" for aborted requests
      return err(playlistResult.error);
    }
    const { text, url: playlistUrl } = playlistResult.value;
    let parsed = parsePlaylist(text, playlistUrl);
    if (parsed.kind === "invalid" && looksLikeJsonText(text)) {
      // DASH-in-JSON manifests (the `master.json` class) ride the HLS pipeline: map the JSON onto
      // the media-playlist shape the segment machinery consumes.
      const json = parseJsonMediaManifest(text, playlistUrl);
      if (json.tag === "Ok") parsed = json.value.playlist;
    }
    if (parsed.kind === "invalid") return err(parsed.reason);

    // Masters were resolved before the transfer started, so anything else here is not a stream.
    if (parsed.kind !== "media") return err("playlist is not downloadable");

    // JSON manifests mark DRM structurally (no EXT-X-KEY), so the key scan below cannot catch
    // them; refuse before any transfer, exactly like the key-based boundary.
    if (parsed.hasDrm) {
      return err("Encrypted media is not supported");
    }

    const segments = parsed.segments;
    if (segments.length === 0) return err("not a valid m3u8");
    // Encryption boundary: the rebuilt scope has no decrypter. Refuse explicitly instead of
    // saving ciphertext; AES-128 is the only standard scheme the original handled itself, and even
    // there we need a WebCrypto implementation that this rebuild deliberately omits.
    // An `#EXT-X-KEY` also covers the initialization section declared by a preceding `#EXT-X-MAP`
    // (RFC 8216 §4.3.2.5), so the map's key belongs to the same boundary. Checking only the media
    // segments let a keyed init be fetched raw and saved as part of a "successful" download.
    const encryptionKeys = segments.flatMap((segment) =>
      [segment.key, segment.map?.key].filter((key) => key !== undefined),
    );
    const methods = [...new Set(encryptionKeys.map((key) => key.method))];
    if (methods.length > 0) {
      return err(
        methods.includes("AES-128")
          ? "AES-128 encrypted HLS is not supported"
          : `Encrypted HLS is not supported (methods: ${methods.join(", ")})`,
      );
    }
    const initSegment = segments.find((segment) => segment.map !== undefined)?.map;
    const descriptors = buildSegmentRequests(toTransferSegments(segments), {
      masterUrl: plan.url,
      carryGetParams: plan.carry_get_params,
      ...(initSegment ? { initSegment: toTransferInit(initSegment) } : {}),
      mediaSequence: parsed.mediaSequence,
    });

    // Reject segments that leave http(s) or reach a private host without being same-origin with
    // the manifest. Fail fast with a clear error showing only the refused target (not the full URL
    // with tokens).
    for (const descriptor of descriptors) {
      const segmentUrl = new URL(descriptor.url);
      if (!isSafeSegmentUrl(segmentUrl, playlistUrl)) {
        return err(`Segment ${refusedTarget(segmentUrl)} refused by URL-safety gate`);
      }
    }
    await this.dress(plan.download_id, context, descriptors.map(({ url }) => url), signal);

    // Scope credential-bearing headers by origin: same-origin segments get captured headers,
    // cross-origin segments (legitimate CDN pattern) get empty headers. Precompute once, reuse in loop.
    interface AnnotatedDescriptor extends SegmentDescriptor {
      requestHeaders: Headers;
    }
    const annotatedDescriptors: AnnotatedDescriptor[] = descriptors.map((d) => ({
      ...d,
      requestHeaders: scopedHeadersFor(d.url, captureOrigin, headers),
    }));

    // fMP4 HLS keeps the planned container. Raw MPEG-TS uses m2ts because .ts is also a
    // TypeScript/Qt source extension and browsers may treat it as text.
    // The assembled source container is independent of the requested output format.
    const extension = initSegment ? "mp4" : "m2ts";
    const staged = stream === undefined
      ? undefined
      : await createStagedFile(stream.root, `${stream.downloadId}${stream.suffix ?? ""}.${extension}`);
    const concurrency = plan.throttle ? THROTTLED_SEGMENT_CONCURRENCY : SEGMENT_CONCURRENCY;
    const chunks: Array<Uint8Array | null | undefined> = new Array(annotatedDescriptors.length);
    let failed = 0;
    let settledSegments = 0;
    /**
     * Planned vs fetched segment duration, used by the E19 completeness gate. Init sections have
     * no duration and drop out of both sums; streams whose playlist has unknown durations keep
     * `totalDurationS = 0` and skip the duration gate instead of guessing.
     */
    const totalDurationS = annotatedDescriptors.reduce(
      (sum, descriptor) => sum + (typeof descriptor.duration_s === "number" ? descriptor.duration_s : 0),
      0,
    );
    let fetchedDurationS = 0;
    let pageSegmentFallbacks = 0;
    let segmentFailureLogs = 0;
    let nextWrite = 0;
    /** Bytes of completed segments waiting for the ordered write head. */
    let retainedBytes = 0;
    /** Set when a segment cannot be buffered: the whole download stops instead of skipping it. */
    let fatal: string | undefined;
    let flushWaiters: Array<() => void> = [];
    const wakeFlushWaiters = (): void => {
      const waiters = flushWaiters;
      flushWaiters = [];
      for (const wake of waiters) wake();
    };
    let writeChain: Promise<void> = Promise.resolve();
    const flushReady = async (): Promise<void> => {
      const ready: Uint8Array[] = [];
      let released = 0;
      while (nextWrite < chunks.length && chunks[nextWrite] !== undefined) {
        const chunk = chunks[nextWrite];
        chunks[nextWrite] = undefined;
        nextWrite += 1;
        if (chunk) {
          ready.push(chunk);
          released += chunk.byteLength;
        }
      }
      for (const chunk of ready) await staged?.append(chunk);
      if (released > 0) {
        retainedBytes -= released;
        wakeFlushWaiters();
      }
    };
    const queueFlush = (): Promise<void> => {
      writeChain = writeChain.then(flushReady);
      return writeChain;
    };
    // Only the contiguous playlist prefix can be written to the staged file, so one slow early
    // segment lets the other workers accumulate finished segments in `chunks`. Wait for a flush
    // before fetching more, so retention is bounded by policy instead of by playlist length. The
    // missing head is always being fetched by its own worker, so waiting here cannot deadlock.
    const waitForFlush = (): Promise<void> =>
      new Promise((resolve) => {
        const wake = (): void => {
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        flushWaiters.push(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    const waitForRetentionBudget = async (): Promise<void> => {
      while (
        staged !== undefined &&
        retainedBytes > this.limits.maxRetainedSegmentBytes &&
        fatal === undefined &&
        !signal?.aborted
      ) {
        await waitForFlush();
      }
    };

    // Segment workers finish out of order, so progress must count completed attempts instead of
    // the worker's assigned index; otherwise the reported percentage can jump and fall back.
    const reportSegmentProgress = (): void => {
      settledSegments += 1;
      const done = settledSegments / annotatedDescriptors.length;
      this.emitProgress(plan.download_id, {
        status: "downloading",
        fetched_bytes_count: bytesBefore + fetchedBytes,
        ...(typeof parsed.duration === "number"
          ? {
              percent: {
                is_known: true,
                value: percentFromRatio(
                  (fromPercent + done * (toPercent - fromPercent)) / 100,
                  IN_PROGRESS_PERCENT_MAX,
                ),
              },
            }
          : { percent: { is_known: false, value: 0 } }),
      });
    };

    const fetchImpl = this.fetchFor(plan.download_id);
    const watch = new StallWatch({ onSilence: () => reportWaiting("no_answer") });

    /** While nothing arrives: does the server still send what it has sent before? */
    const isServerAlive = async (): Promise<boolean> => {
      const status = await this.statusOfDelivered(plan.download_id, context, over.controller.signal);
      return status !== undefined && status < 500 && status !== 429;
    };
    const throughOutages = <T>(request: () => Promise<Result<T, RetryError>>): Promise<Result<T, RetryError>> =>
      this.throughOutages(request, plan.download_id, context, reportWaiting, over.controller.signal);

    /** The servers of this stream, and how many segments each still has to deliver. */
    const servers = new Map<string, { pace: HostPace; segmentsLeft: number }>();
    const serverOf = (url: string): { pace: HostPace; segmentsLeft: number } => {
      const { host } = new URL(url);
      const server = servers.get(host) ?? { pace: this.paceOf(host), segmentsLeft: 0 };
      servers.set(host, server);
      return server;
    };
    for (const { url } of annotatedDescriptors) serverOf(url).segmentsLeft += 1;
    /** Aborted when the download is cancelled or has failed: whatever still runs or waits then ends. */
    const over = linkedController(signal);
    const leaveServers = [...servers.values()].map((server) =>
      server.pace.join({
        remaining: () => server.segmentsLeft,
        // A pause is deliberate waiting, not a stalled transfer: this also keeps the service's
        // watchdog calm.
        onPause: () => reportWaiting("rate_limit"),
      }),
    );

    const worker = async (): Promise<void> => {
      for (;;) {
        // Check for abort before fetching next segment
        if (signal?.aborted || fatal !== undefined) return;
        await waitForRetentionBudget();
        if (signal?.aborted || fatal !== undefined) return;

        const index = nextIndex();
        if (index === undefined) return;
        const descriptor = annotatedDescriptors[index];
        if (!descriptor) return;
        if (descriptor.aes128) {
          throw new Error("Encrypted HLS is not supported");
        }
        const server = serverOf(descriptor.url);
        const { pace } = server;
        // A 403 before any 429 is an authorization rejection (for example a missing bot-protection
        // cookie or page request context). After a 429 the host also uses it for some of the requests
        // over the limit, so those must be retried instead of skipped.
        const isRateLimitFailure = ({ kind, status, retryAfterMs }: RetryError): boolean =>
          kind === "http" &&
          (status === 429 || (status === 403 && (pace.isRecovering || retryAfterMs !== undefined)));
        const fetchSegment = async (watched: WatchedRequest): ReturnType<typeof fetchBytes> => {
          const wanted = descriptor.range === undefined ? undefined : parseByteRange(descriptor.range);
          const wantedBytes = wanted === undefined ? undefined : wanted.end - wanted.start + 1;
          const result = await fetchBytes(
            fetchImpl,
            descriptor.url,
            {
              headers: descriptor.requestHeaders,
              signal: watched.signal,
              ...(descriptor.range ? { range: descriptor.range } : {}),
            },
            {
              signal: over.controller.signal,
              timeoutMs: Number.POSITIVE_INFINITY,
              onBytes: watched.onBytes,
              // A server that ignores Range answers with the whole file. A small one can be cut to
              // size; reading a large one again for every segment would multiply the traffic.
              maxBytes:
                wantedBytes === undefined
                  ? this.limits.maxSegmentBytes
                  : Math.min(this.limits.maxSegmentBytes, Math.max(wantedBytes, MAX_UNRANGED_FILE_BYTES)),
              redirect: "error",
            },
          );
          if (descriptor.range === undefined) return result;
          if (result.tag === "Err") {
            return result.error.kind === "too_large" && (wantedBytes ?? 0) <= this.limits.maxSegmentBytes
              ? err(otherError("the server ignored the segment's byte range"))
              : result;
          }
          const part = bytesForRange(descriptor.range, {
            status: result.value.status,
            body: result.value.bytes,
            contentRange: result.value.headers?.get("content-range") ?? null,
          });
          return part.tag === "Ok"
            ? ok({ ...result.value, bytes: part.value })
            : err(otherError(`segment range rejected: ${part.error}`));
        };
        const noteDelivery = (): void => {
          const { url, range, requestHeaders } = descriptor;
          context.delivered = { url, headers: requestHeaders, ...(range === undefined ? {} : { range }) };
        };
        let forbiddenReplies = 0;
        let stalls = 0;
        /** Stalls that this segment is to blame for, and not the server as a whole. */
        let ownStalls = 0;
        const fetchSegmentPaced = async (): Promise<Awaited<ReturnType<typeof fetchSegment>>> => {
          for (;;) {
            const turn = await pace.enter(over.controller.signal);
            if (turn === undefined) return err(abortedError());
            try {
              const result = await watch.run(stalls, fetchSegment);
              if (result.tag === "Ok") {
                noteDelivery();
                pace.accept(turn);
                return result;
              }
              if (result.error.kind === "stalled") {
                stalls += 1;
                const { scope } = result.error;
                if (scope === "request" || (scope === "silence" && (await isServerAlive()))) {
                  ownStalls += 1;
                  // Every other time the caller gets to try something else.
                  if (ownStalls % 2 === 0) return result;
                }
                console.info(
                  "[media-downloader] asking for segment",
                  index + 1,
                  "again:",
                  result.error.message,
                  describeSegmentTarget(descriptor.url),
                );
                continue;
              }
              // A host that limits rates also answers some requests with 403, but a segment that
              // never gets anything else is simply forbidden and must not hold up the others.
              if (result.error.status === 403 && (forbiddenReplies += 1) > MAX_FORBIDDEN_REPLIES) {
                return err({ ...result.error, kind: "other", message: "HTTP 403" });
              }
              const { status, retryAfterMs } = result.error;
              if (isRateLimitFailure(result.error) && pace.refuse(turn, { retryAfterMs, isCertain: status === 429 })) {
                continue;
              }
              return result;
            } finally {
              pace.leave(turn);
            }
          }
        };
        const fetchSegmentInPage = async (): Promise<Awaited<ReturnType<typeof fetchSegment>>> => {
          const viaPage = await this.requestPageBytes(
            plan.download_id,
            descriptor.url,
            descriptor.range,
            over.controller.signal,
          );
          // A stream that needed its page before cannot go on without it.
          if (viaPage === PAGE_IS_GONE && pageSegmentFallbacks > 0) return err(disconnectedError(PAGE_GONE));
          if (typeof viaPage !== "string") return err(networkError("the page did not get it, either"));
          noteDelivery();
          pageSegmentFallbacks += 1;
          if (pageSegmentFallbacks === 1) {
            console.info("[media-downloader] fetching blocked media segments through the page context");
          }
          return ok({ bytes: decodeBase64(viaPage), status: 200 });
        };
        const response = await (async () => {
          const first = await throughOutages(fetchSegmentPaced);
          if (
            first.tag === "Err" &&
            (first.error.kind === "aborted" || signal?.aborted || fatal !== undefined)
          ) {
            return first;
          }
          if (first.tag === "Err" && segmentFailureLogs < 3) {
            segmentFailureLogs += 1;
            console.warn(
              "[media-downloader] segment",
              index + 1,
              "request failed:",
              first.error.kind,
              first.error.kind === "http" && first.error.status !== undefined
                ? `HTTP ${first.error.status}`
                : "",
              describeSegmentTarget(descriptor.url),
            );
          }
          if (
            first.tag === "Err" &&
            (isRateLimitFailure(first.error) || ["refused", "disconnected"].includes(first.error.kind))
          ) {
            return first;
          }
          if (
            first.tag === "Err" &&
            first.error.kind !== "aborted" &&
            first.error.kind !== "too_large" &&
            (first.error.kind !== "http" ||
              first.error.status === 401 ||
              first.error.status === 403 ||
              first.error.status === 416)
          ) {
            const viaPage = await throughOutages(fetchSegmentInPage);
            if (viaPage.tag === "Ok" || viaPage.error.kind === "disconnected") return viaPage;
          }
          if (first.tag === "Ok") return first;
          if (first.error.kind === "aborted" || first.error.kind === "too_large") return first;
          return withSegmentRetry(() => throughOutages(fetchSegmentPaced), over.controller.signal);
        })();
        if (
          response.tag === "Err" &&
          (response.error.kind === "aborted" || signal?.aborted || fatal !== undefined)
        ) {
          return;
        }
        if (response.tag === "Err") {
          if (isRateLimitFailure(response.error)) {
            fatal =
              `Server rate limit reached (HTTP ${response.error.status ?? "?"}); ` +
              "try again later";
            throw new Error(fatal);
          }
          // A stream that leads into the user's network is refused as a whole, like one that names
          // such an address outright. Without a connection no other segment would arrive, either.
          if (response.error.kind === "refused" || response.error.kind === "disconnected") {
            fatal = failureText(response.error);
            throw new Error(fatal);
          }
          // An over-ceiling body is not a transient failure and must not be skipped like one: the
          // saved file would be missing a segment while still reported as complete. Stop instead.
          if (response.error.kind === "too_large") {
            fatal =
              `Segment ${index + 1} of ${annotatedDescriptors.length} exceeds the ` +
              `${this.limits.maxSegmentBytes} byte in-memory limit; refusing to buffer it`;
            throw new Error(fatal);
          }
          failed += 1;
          // The shared policy decides whether this failure is tolerable: the first segment is
          // mandatory, and too many failures abort instead of being skipped into a short file.
          const failure = classifySegmentFailure({
            failedSegments: failed,
            totalSegments: annotatedDescriptors.length,
            // Nothing after an initialization section can be played without it.
            isFirst: index === 0 || descriptor.isInit === true,
          });
          if (failure.tag === "Err") {
            // Report the recovered message verbatim: the service maps it back to the original
            // ending-reason taxonomy, so an "Error:" prefix would break the match.
            fatal = failure.error.message ?? "segment failure";
            throw new Error(fatal);
          }
          const status =
            response.error.kind === "http" && response.error.status !== undefined
              ? ` (HTTP ${response.error.status})`
              : "";
          console.warn(
            "[media-downloader] segment",
            index + 1,
            "of",
            annotatedDescriptors.length,
            "failed; skipping:",
            response.error.kind,
            status,
            response.error.message ?? "",
            describeSegmentTarget(descriptor.url),
          );
          chunks[index] = null;
          server.segmentsLeft -= 1;
          if (staged !== undefined) await queueFlush();
          reportSegmentProgress();
          continue;
        }
        chunks[index] = response.value.bytes;
        server.segmentsLeft -= 1;
        if (typeof descriptor.duration_s === "number") fetchedDurationS += descriptor.duration_s;
        retainedBytes += response.value.bytes.byteLength;
        fetchedBytes += response.value.bytes.byteLength;
        if (staged !== undefined) {
          await queueFlush();
        } else if (fetchedBytes > this.limits.maxUnstagedHlsBytes) {
          // No staging means every segment stays in RAM for the final concatenate/mux step.
          fatal = `Playlist output exceeds the ${this.limits.maxUnstagedHlsBytes} byte in-memory limit`;
          throw new Error(fatal);
        }
        reportSegmentProgress();
      }
    };

    let cursor = 0;
    const nextIndex = (): number | undefined => (cursor < annotatedDescriptors.length ? cursor++ : undefined);

    try {
      await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
      await writeChain;
    } catch (error) {
      over.controller.abort();
      wakeFlushWaiters();
      if (staged !== undefined) await staged.abort().catch(() => undefined);
      // Check if error was due to abort
      if (signal?.aborted) {
        return err("user_abort");
      }
      return err(fatal ?? String(error));
    } finally {
      over.dispose();
      for (const leaveServer of leaveServers) leaveServer();
    }

    // Final abort check (detect late abort after loop completes)
    if (signal?.aborted) {
      if (staged !== undefined) await staged.abort().catch(() => undefined);
      return err("user_abort");
    }

    if (isTooManyFailedSegments(failed, annotatedDescriptors.length)) {
      if (staged !== undefined) await staged.abort().catch(() => undefined);
      return err("Too many invalid segments, aborting download.");
    }
    // Output acceptance gates (E19): a completed download whose fetched duration covers less than
    // 95 % of the planned one (with at least 5 % progress) is reported as incomplete instead of
    // being saved as a silently short file; under 1000 bytes is a hard failure.
    const completeness = checkOutputCompleteness({
      outputBytes: fetchedBytes,
      ...(totalDurationS > 0 ? { durationS: totalDurationS, outputDurationMs: fetchedDurationS * 1000 } : {}),
    });
    if (completeness.tag === "Err") {
      if (staged !== undefined) await staged.abort().catch(() => undefined);
      return err(endingReasonToMessage(completeness.error));
    }
    // Accepted, but not whole: the caller has to tell the user what the file is missing.
    if (failed > 0) {
      context.gaps.push({
        kind: "missing_segments",
        missing: failed,
        total: annotatedDescriptors.length,
        ...(totalDurationS > 0 ? { seconds: totalDurationS - fetchedDurationS } : {}),
      });
    }
    if (parsed.isLive) {
      context.gaps.push({
        kind: "live_window",
        ...(totalDurationS > 0 ? { seconds: totalDurationS } : {}),
      });
    }

    const available = chunks.filter((chunk): chunk is Uint8Array => chunk instanceof Uint8Array);
    return ok({
      bytes: staged === undefined ? concatenate(available) : new Uint8Array(),
      extension,
      totalBytes: fetchedBytes,
      ...(staged !== undefined ? { staged } : {}),
      ...(typeof parsed.duration === "number" ? { duration: parsed.duration } : {}),
    });
  }

  /** Status of a request that was answered before, made once more; undefined without an answer. */
  private async statusOfDelivered(
    downloadId: string,
    { delivered }: TransferContext,
    signal: AbortSignal | undefined,
  ): Promise<number | undefined> {
    if (delivered === undefined) return undefined;
    const { url, range, headers } = delivered;
    const answer = await fetchBytes(
      this.fetchFor(downloadId),
      url,
      // The browser may still have this answer, but it is the server that is asked for.
      { headers, cache: "no-store", ...(range === undefined ? {} : { range }) },
      { signal, redirect: "error", stopAfterBytes: 1, timeoutMs: ALIVE_CHECK_TIMEOUT_MS },
    );
    return answer.tag === "Ok" ? answer.value.status : answer.error.status;
  }

  /**
   * Find out why a request got no answer. When nothing else does, either, it is the connection, and
   * this waits until there is one again. A download that has not received anything yet cannot tell.
   */
  private reconnect(
    downloadId: string,
    context: TransferContext,
    onWaiting: (reason: WaitReason) => void,
    signal: AbortSignal | undefined,
  ): Promise<Connection> {
    const lookAfter = async (): Promise<Connection> => {
      const outage = new Outage(onWaiting);
      for (let connection: Connection = "fine"; ; connection = "back") {
        if (context.delivered === undefined || signal?.aborted) return "fine";
        const status = await this.statusOfDelivered(downloadId, context, signal);
        if (status !== undefined && status < 500) return connection;
        if (!(await outage.wait(signal))) return "lost";
      }
    };
    context.reconnecting ??= lookAfter().finally(() => {
      context.reconnecting = undefined;
    });
    return context.reconnecting;
  }

  /** Make a request again for as long as it only fails because the connection is gone. */
  private async throughOutages<T>(
    request: () => Promise<Result<T, RetryError>>,
    downloadId: string,
    context: TransferContext,
    onWaiting: (reason: WaitReason) => void,
    signal: AbortSignal | undefined,
  ): Promise<Result<T, RetryError>> {
    for (let outages = 0; ; outages += 1) {
      const result = await request();
      if (result.tag === "Ok" || !isConnectionError(result.error) || outages >= MAX_OUTAGES) return result;
      const connection = await this.reconnect(downloadId, context, onWaiting, signal);
      if (connection === "lost") return err(disconnectedError());
      if (connection === "fine") return result;
    }
  }

  /**
   * Have the service give the requests to these servers the page's headers, like the page's own
   * player sends them. A server that looks at them refused every segment once without them, and the
   * page had to fetch it instead.
   */
  private async dress(
    downloadId: string,
    { dressed }: TransferContext,
    urls: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const origins = [...new Set(urls.map((url) => new URL(url).origin))]
      .filter((origin) => !dressed.has(origin))
      .slice(0, Math.max(0, MAX_DRESSED_SERVERS - dressed.size));
    if (origins.length === 0) return;
    for (const origin of origins) dressed.add(origin);
    await this.ask(
      RELAY_MESSAGES.WorkerHostsRequest,
      { download_id: downloadId, origins },
      HOSTS_TIMEOUT_MS,
      signal,
    );
  }

  private paceOf(host: string): HostPace {
    let pace = this.paces.get(host);
    if (pace === undefined) {
      pace = new HostPace({
        baseDelayMs: this.deps.rateLimitBaseDelayMs,
        onLearned: (summary) => console.warn("[media-downloader]", host, summary),
      });
      this.paces.set(host, pace);
    }
    return pace;
  }

  private async fetchPlaylistText(
    downloadId: string,
    url: URL,
    captureOrigin: string,
    headers: Headers,
    signal?: AbortSignal,
    /** Given once the download has begun, so that a lost connection is waited for. */
    underway?: { context: TransferContext; onWaiting: (reason: WaitReason) => void },
  ): Promise<Result<PlaylistText, string>> {
    // A playlist this transfer was pointed at obeys the segment policy: unsafe URLs are refused
    // before any request, and captured credentials never leave the origin they were captured for.
    if (!isSafeManifestChildUrl(url, captureOrigin)) {
      return err(`Playlist ${refusedTarget(url)} refused by URL-safety gate`);
    }
    const scoped = scopedHeadersFor(url.href, captureOrigin, headers);
    const fetchImpl = this.fetchFor(downloadId);
    const pace = this.paceOf(url.host);
    let isWorthWaiting = false;
    const fetchOnce = async (): ReturnType<typeof fetchBytes> => {
      const turn = await pace.enter(signal ?? new AbortController().signal);
      if (turn === undefined) return err(abortedError());
      try {
        const result = await fetchBytes(
          fetchImpl,
          url.href,
          { headers: scoped },
          { signal, maxBytes: MAX_HLS_MANIFEST_BYTES, redirect: "error" },
        );
        if (result.tag === "Ok") pace.accept(turn);
        else if (result.error.status === 429) {
          isWorthWaiting = pace.refuse(turn, { retryAfterMs: result.error.retryAfterMs, isCertain: true });
        }
        return result;
      } finally {
        pace.leave(turn);
      }
    };
    const isLimited = (error: RetryError): boolean => error.status === 429;
    const leaveServer = pace.join({
      remaining: () => 1,
      onPause: () => this.emitProgress(downloadId, { status: "downloading", waiting: "rate_limit" }),
    });
    try {
      const fetchRepeatedly = (): ReturnType<typeof fetchBytes> =>
        withRetry(fetchOnce, {
          ...MANIFEST_RETRY_POLICY,
          isTerminal: (error) => isLimited(error) || isTerminalRetryError(error),
          signal,
        });
      let response =
        underway === undefined
          ? await fetchRepeatedly()
          : await this.throughOutages(fetchRepeatedly, downloadId, underway.context, underway.onWaiting, signal);
      if (
        response.tag === "Err" &&
        !["aborted", "refused", "too_large", "disconnected"].includes(response.error.kind)
      ) {
        // Some CDNs reject extension-originated requests but accept the page's own fetch.
        const viaPage = await this.requestPagePlaylist(downloadId, url.href, signal);
        if (viaPage !== undefined) {
          console.info(
            "[media-downloader] fetched",
            url.hostname,
            "manifest through the page context after",
            response.error.kind === "http" ? `HTTP ${response.error.status}` : response.error.kind,
          );
          return ok(viaPage);
        }
        // A server that limits requests refuses playlists like everything else, for example when a
        // download is started again right after it was finished. It will not do so for ever.
        while (response.tag === "Err" && isLimited(response.error) && isWorthWaiting) response = await fetchOnce();
      }
      if (response.tag === "Ok") {
        return ok({
          text: new TextDecoder().decode(response.value.bytes),
          url: new URL(response.value.finalUrl ?? url.href),
        });
      }
      const { kind, status, message = "manifest fetch failed" } = response.error;
      if (kind === "aborted") return err("user_abort");
      if (["refused", "disconnected", "network"].includes(kind)) return err(failureText(response.error));
      return err(kind === "http" && status !== undefined ? `${message} (HTTP ${status})` : message);
    } finally {
      leaveServer();
    }
  }

  /** Ask the service something only it can find out; an empty object when it cannot, either. */
  private ask(
    name: string,
    question: { download_id: string } & Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.resolve({});
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (answer: Record<string, unknown>): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.questions.delete(requestId);
        resolve(answer);
      };
      const onAbort = (): void => finish({});
      const timer = setTimeout(() => finish({}), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.questions.set(requestId, finish);
      this.post(name, { request_id: requestId, ...question }, Channel.FromWorkerToService);
    });
  }

  /** A manifest text, fetched by the originating page frame. */
  private async requestPagePlaylist(
    downloadId: string,
    href: string,
    signal?: AbortSignal,
  ): Promise<PlaylistText | undefined> {
    const answer = await this.ask(
      RELAY_MESSAGES.WorkerFetchTextRequest,
      { download_id: downloadId, url: href },
      20_000,
      signal,
    );
    if (typeof answer.text !== "string") return undefined;
    return { text: answer.text, url: new URL(typeof answer.url === "string" ? answer.url : href) };
  }

  /** A segment (or the given part of it) as base64, fetched by the originating page frame. */
  private async requestPageBytes(
    downloadId: string,
    href: string,
    range: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | typeof PAGE_IS_GONE | undefined> {
    const answer = await this.ask(
      RELAY_MESSAGES.WorkerFetchBytesRequest,
      { download_id: downloadId, url: href, ...(range === undefined ? {} : { range }) },
      30_000,
      signal,
    );
    if (answer.isPageGone === true) return PAGE_IS_GONE;
    return typeof answer.base64 === "string" ? answer.base64 : undefined;
  }

  /**
   * The `fetch` for everything a download requests. Its requests never follow a redirect by
   * themselves; the service sees where a refused one pointed to and checks that address first.
   */
  private fetchFor(downloadId: string): FetchLike {
    return checkedFetch(this.deps.fetchImpl, async (mark, signal) => {
      const answer = await this.ask(
        RELAY_MESSAGES.WorkerNextStopRequest,
        { download_id: downloadId, mark },
        NEXT_STOP_TIMEOUT_MS,
        signal,
      );
      return (answer.step as RedirectStep | undefined) ?? { kind: "none" };
    });
  }

  private emitProgress(downloadId: string, progress: DownloadProgress): void {
    const state = this.active.get(downloadId);
    if (state) {
      const now = this.now();
      const progressIsKnown = progress.percent?.is_known === true;
      if (
        progress.status === "downloading" &&
        progress.waiting === undefined &&
        now - state.lastProgressAt < PROGRESS_INTERVAL_MS &&
        !(progressIsKnown && state.lastProgressWasKnown !== true)
      ) {
        return;
      }
      state.lastProgressAt = now;
      if (progress.status === "downloading" && progress.waiting === undefined) {
        state.lastProgressWasKnown = progressIsKnown;
      }
    }
    this.post(
      MSG.worker.DownloadProgress,
      { download_id: downloadId, progress } satisfies DownloadProgressPayload,
      Channel.FromWorkerToService,
    );
  }

  private post(name: string, data: unknown, channel: number): void {
    this.deps.channel.postMessage({ msg: { name, data }, channel });
  }
}

/** Name a refused URL in an error: the host when it has one, otherwise the scheme. */
function refusedTarget(url: URL): string {
  return url.hostname === "" ? `scheme ${url.protocol}` : `host ${url.hostname}`;
}

/**
 * AES-128 reference for one parser key, or `undefined` when the transfer layer cannot use it.
 * The worker refuses encrypted HLS before building descriptors; carrying the reference keeps the
 * transfer model honest (an init and a media segment use the same shape) instead of silently
 * dropping the key of an `#EXT-X-MAP`.
 */
function aes128Of(
  key: ParsedSegment["key"],
): { url: URL; iv?: Uint8Array } | undefined {
  if (key === undefined || key.method !== "AES-128" || key.uri === undefined) return undefined;
  return { url: key.uri, ...(key.iv ? { iv: ivFromHex(key.iv) } : {}) };
}

/** Map the parser's segment shape onto the transfer layer's descriptor input. */
export function toTransferSegments(segments: readonly ParsedSegment[]): TransferSegment[] {
  return segments.map((segment) => {
    const encryption = aes128Of(segment.key);
    const initEncryption = aes128Of(segment.map?.key);
    return {
      url: segment.uri,
      ...(segment.byterange ? { byte_range: { offset: segment.byterange.offset, length: segment.byterange.length } } : {}),
      ...(encryption ? { encryption } : {}),
      ...(segment.map
        ? {
            init: {
              url: segment.map.uri,
              ...(segment.map.byterange
                ? { byte_range: { offset: segment.map.byterange.offset, length: segment.map.byterange.length } }
                : {}),
              ...(initEncryption ? { encryption: initEncryption } : {}),
            },
          }
        : {}),
      ...(segment.duration !== undefined ? { duration_s: segment.duration } : {}),
    };
  });
}

function toTransferInit(map: NonNullable<ParsedSegment["map"]>): HlsInitSegment {
  const encryption = aes128Of(map.key);
  return {
    url: map.uri,
    ...(map.byterange ? { byte_range: { offset: map.byterange.offset, length: map.byterange.length } } : {}),
    ...(encryption ? { encryption } : {}),
  };
}

function ivFromHex(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, "");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < Math.min(16, clean.length / 2); i++) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Loggable URL shape without signed query values: host, query names, and obvious expiry. */
function describeSegmentTarget(raw: string, now = Date.now()): string {
  try {
    const url = new URL(raw);
    const names = [...url.searchParams.keys()].slice(0, 8);
    const expiry: string[] = [];
    for (const [name, value] of url.searchParams) {
      if (!/exp(?:ire|ires|iry|ires_at|iration)?|valid_until|deadline/iu.test(name)) continue;
      if (!/^\d{9,13}$/u.test(value)) continue;
      const millis = value.length > 10 ? Number(value) : Number(value) * 1000;
      expiry.push(`${name}=${Math.round((millis - now) / 1000)}s`);
    }
    return `${url.hostname}${names.length > 0 ? ` params=[${names.join(",")}]` : ""}${
      expiry.length > 0 ? ` (${expiry.join(",")})` : ""
    }`;
  } catch {
    return "invalid-url";
  }
}

/** Boot the worker in its real environment. Kept as a named function so the module has no
 * import-time side effects during tests. The ffmpeg runner is constructed here with its log
 * stream forwarded into the worker's progress reporting (see `onFfmpegLog`). */
export function bootDownloadWorker(
  channel: BroadcastChannelLike,
  options: { ffmpeg?: FfmpegRunnerLike; openRoot?: () => Promise<OpfsRoot | undefined> } = {},
): DownloadWorker {
  const openRoot = options.openRoot ?? openOpfsRoot;
  const runner: FfmpegRunnerLike =
    options.ffmpeg ??
    new FfmpegRunner(defaultVendorBase(), (line) => worker.onFfmpegLog(line));
  const worker = new DownloadWorker({
    channel,
    fetchImpl: fetchAdapter,
    openRoot,
    ffmpeg: runner,
  });
  // Start listening immediately, but do not announce readiness until stale staging files
  // from a previous worker lifetime have been purged. Otherwise the first download can race
  // the purge and have its fresh staging file deleted.
  worker.start(false);
  void openRoot()
    .then((root) => (root ? purgeStaging(root) : 0))
    .catch(() => undefined)
    .finally(() => worker.announceReady());
  return worker;
}

export { removeStagedFile, httpFailureReason, otherFailureReason };
