/**
 * Service-side client for the offscreen download worker.
 *
 * Evidence: 01-messaging-runtime.md §2 and 04-download-transfer.md §2.1/§2.2. The original
 * (`Hn`, `ru`, `Xt`) creates the offscreen document on first use, waits for an `is_ready`
 * handshake with a 10 s timeout, posts serde-encoded download plans over
 * `BroadcastChannel("worker_service")` (channel 2), and correlates worker state updates by
 * `download_id` (channel 3).
 *
 * Browser surfaces are injected so the whole client is testable with a fake channel.
 */
import { Channel, WORKER_SERVICE_CHANNEL, type ChannelValue } from "../protocol/channels.js";
import { MSG } from "../protocol/messages.js";
import type { DownloadPlan, DownloadProgress, TransferOutcome } from "../core/types.js";
import type { DownloadProgressPayload } from "../protocol/messages.js";
import type { RedirectStep } from "../transfer/checked-fetch.js";
import type { BroadcastChannelLike, OffscreenGateway } from "./gateways.js";
import { decode, encode } from "../protocol/serde.js";
import { RELAY_MESSAGES } from "../protocol/rebuild-messages.js";

/** Handshake timeout for the offscreen worker (proven: 10 000 ms). */
export const WORKER_READY_TIMEOUT_MS = 10_000;
/** Channel used for `is_ready` / `is_ready_success`. */
export const WORKER_ENVELOPE_CHANNEL: ChannelValue = Channel.FromServiceToWorker;

export interface WorkerEnvelope {
  msg: { name: string; data: unknown };
  channel: ChannelValue;
}

export interface PendingDownload {
  resolve: (outcome: TransferOutcome) => void;
  reject: (error: unknown) => void;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface WorkerClientOptions {
  channel: BroadcastChannelLike;
  offscreen: OffscreenGateway;
  /** URL of the offscreen document that hosts the worker. */
  offscreenUrl: string;
  /** Poll interval for the readiness handshake. */
  readyTimeoutMs?: number;
  /** Clean up a result whose download was cancelled or timed out. */
  onLateOutcome?: (outcome: TransferOutcome) => void;
  /** Fetch a manifest text in the page context when the worker request is blocked there. */
  onFetchText?: (request: { download_id: string; url: string }) => Promise<PageText | undefined>;
  /** Fetch a media segment in the page context when the worker request is blocked. */
  onFetchBytes?: (request: PageBytesRequest) => Promise<PageBytes | undefined>;
  /** Say where a failed request of the worker was redirected to, once that address is checked. */
  onNextStop?: (request: { download_id: string; mark: string }) => Promise<RedirectStep>;
  /** Give the worker's requests to these servers the headers of the page. */
  onPrepareHosts?: (request: { download_id: string; origins: string[] }) => Promise<void>;
}

export interface PageText {
  text: string;
  /** Address it came from in the end; relative addresses in it count from there. */
  url: string;
}

/** The segment, or that there is no page any more that could fetch it. */
export type PageBytes = { base64: string } | { isPageGone: true };

export interface PageBytesRequest {
  download_id: string;
  url: string;
  /** `bytes=<start>-<end>` of a byte-range segment; the reply must hold exactly that part. */
  range?: string;
}

/** Worker errors arrive either as strings or as {download_id, error} objects. */
export function workerErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const candidate = (error as { error?: unknown }).error;
    if (typeof candidate === "string") return candidate;
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

export class WorkerClient {
  private readonly channel: BroadcastChannelLike;
  private readonly offscreen: OffscreenGateway;
  private readonly offscreenUrl: string;
  private readonly readyTimeoutMs: number;
  private readonly onLateOutcome?: (outcome: TransferOutcome) => void;
  private readonly onFetchText?: WorkerClientOptions["onFetchText"];
  private readonly onFetchBytes?: WorkerClientOptions["onFetchBytes"];
  private readonly onNextStop?: WorkerClientOptions["onNextStop"];
  private readonly onPrepareHosts?: WorkerClientOptions["onPrepareHosts"];
  private readonly pending = new Map<string, PendingDownload>();
  private ready = false;
  private preparing?: Promise<void>;
  private detach?: () => void;

  constructor(options: WorkerClientOptions) {
    this.channel = options.channel;
    this.offscreen = options.offscreen;
    this.offscreenUrl = options.offscreenUrl;
    this.readyTimeoutMs = options.readyTimeoutMs ?? WORKER_READY_TIMEOUT_MS;
    this.onLateOutcome = options.onLateOutcome;
    this.onFetchText = options.onFetchText;
    this.onFetchBytes = options.onFetchBytes;
    this.onNextStop = options.onNextStop;
    this.onPrepareHosts = options.onPrepareHosts;
    this.listen();
  }

  /** True once the worker answered `is_ready_success`. */
  isReady(): boolean {
    return this.ready;
  }

  /** Ensure the offscreen document and worker exist; idempotent and concurrency-safe. */
  async ensureReady(): Promise<void> {
    if (this.ready) return;
    const preparing = (this.preparing ??= this.prepare());
    try {
      await preparing;
    } finally {
      if (this.preparing === preparing) this.preparing = undefined;
    }
  }

  private async prepare(): Promise<void> {
    await this.offscreen.ensureDocument(
      this.offscreenUrl,
      "WORKERS",
      "Needed to create workers",
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.channel.removeEventListener("message", onMessage);
        console.error(
          "[media-downloader] worker handshake timed out after",
          this.readyTimeoutMs,
          "ms — check the offscreen document console for worker errors",
        );
        reject(new Error("Timed out waiting for the worker to start"));
      }, this.readyTimeoutMs);
      const onMessage = (event: { data: unknown }): void => {
        const envelope = event.data as WorkerEnvelope;
        if (envelope?.channel !== Channel.FromWorkerToService) return;
        if (envelope.msg?.name !== MSG.worker.IsReadySuccess) return;
        clearTimeout(timer);
        this.channel.removeEventListener("message", onMessage);
        console.info("[media-downloader] download worker ready");
        this.ready = true;
        resolve();
      };
      this.channel.addEventListener("message", onMessage);
      this.post(MSG.worker.IsReady, null);
    });
  }

  /** Run one download plan; resolves with the worker's outcome. */
  async download(plan: DownloadPlan, onProgress?: (progress: DownloadProgress) => void): Promise<TransferOutcome> {
    await this.ensureReady();
    const downloadId = plan.download_id;
    const completion = new Promise<TransferOutcome>((resolve, reject) => {
      this.pending.set(downloadId, { resolve, reject, onProgress });
    });
    this.post(MSG.worker.Download, { download_args: encode(plan) });
    return completion;
  }

  /** Page-context relay: the worker stages chunks forwarded by the service worker. */
  async streamDownload(
    plan: DownloadPlan,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<TransferOutcome> {
    await this.ensureReady();
    return this.startStreamDownload(plan, onProgress);
  }

  /**
   * Await worker readiness, then post relay_start and return the completion promise.
   *
   * Callers must not post chunks until this resolves: BroadcastChannel preserves per-sender
   * order only, and the worker drops chunks that arrive before relay_start.
   */
  async openStreamDownload(
    plan: DownloadPlan,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<{ completion: Promise<TransferOutcome> }> {
    await this.ensureReady();
    return { completion: this.startStreamDownload(plan, onProgress) };
  }

  private startStreamDownload(
    plan: DownloadPlan,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<TransferOutcome> {
    const completion = new Promise<TransferOutcome>((resolve, reject) => {
      this.pending.set(plan.download_id, { resolve, reject, onProgress });
    });
    this.post(RELAY_MESSAGES.WorkerRelayStart, { download_args: encode(plan) });
    return completion;
  }

  /** Forward one relayed body chunk to the worker. */
  sendRelayChunk(downloadId: string, chunk: Uint8Array, totalBytes?: number): void {
    this.post(RELAY_MESSAGES.WorkerRelayChunk, {
      download_id: downloadId,
      data: chunk,
      ...(totalBytes === undefined ? {} : { total_bytes: totalBytes }),
    });
  }

  endRelay(downloadId: string): void {
    this.post(RELAY_MESSAGES.WorkerRelayEnd, { download_id: downloadId });
  }

  abortRelay(downloadId: string): void {
    this.post(RELAY_MESSAGES.WorkerRelayAbort, { download_id: downloadId });
  }

  /** Reject and forget a download that the service no longer awaits. */
  cancel(downloadId: string): void {
    const pending = this.pending.get(downloadId);
    if (pending === undefined) return;
    this.pending.delete(downloadId);
    pending.reject(new Error("download cancelled"));
  }

  /** Ask the worker to abort a running download. */
  abort(downloadId: string): void {
    this.post(MSG.worker.AbortDownload, { download_id: downloadId });
  }

  /** Release the blob URL created by the worker for a finished download. */
  revokeBlobUrl(blobUrl: string): void {
    this.post(MSG.worker.RevokeBlobUrl, { blob_url: blobUrl });
  }

  dispose(): void {
    this.detach?.();
    this.detach = undefined;
    for (const pending of this.pending.values()) pending.reject(new Error("worker client disposed"));
    this.pending.clear();
  }

  private post(name: string, data: unknown): void {
    this.channel.postMessage({ msg: { name, data }, channel: Channel.FromServiceToWorker });
  }

  private listen(): void {
    const listener = (event: { data: unknown }): void => {
      const envelope = event.data as WorkerEnvelope;
      if (envelope?.channel !== Channel.FromWorkerToService) return;
      const name = envelope.msg?.name;
      const data = envelope.msg?.data;
      if (name === MSG.worker.IsReadySuccess) {
        this.ready = true;
        return;
      }
      if (this.answer(name, data)) return;
      if (name === MSG.worker.DownloadProgress) {
        const payload = data as DownloadProgressPayload;
        this.pending.get(payload.download_id)?.onProgress?.(payload.progress);
        return;
      }
      if (name === MSG.worker.DownloadResult) {
        const outcome = unwrapMaybeSerde(data) as TransferOutcome;
        const outcomeId =
          typeof outcome?.download_id === "string" && outcome.download_id.length > 0
            ? outcome.download_id
            : undefined;
        // Correlate strictly by download id whenever the payload carries one. Only an id-less
        // result may fall back to the sole pending request: a non-matching id is a late result
        // from a cancelled/timed-out download and must not resolve an unrelated transfer.
        const pending = outcomeId !== undefined
          ? this.pending.get(outcomeId)
          : this.pending.size === 1
            ? [...this.pending.values()][0]
            : undefined;
        if (!pending) {
          // A late result: release its blob and staged file instead of handing it to a different
          // download (which would save it under that download's plan and name).
          if (outcome.internal_bloburl) this.revokeBlobUrl(outcome.internal_bloburl);
          this.onLateOutcome?.(outcome);
          return;
        }
        for (const [id, candidate] of this.pending) {
          if (candidate === pending) this.pending.delete(id);
        }
        pending.resolve(outcome);
        return;
      }
      if (name === MSG.worker.DownloadError) {
        const payload = data as { download_id?: string; error?: unknown };
        const pending = payload.download_id ? this.pending.get(payload.download_id) : undefined;
        if (!pending) return;
        this.pending.delete(payload.download_id as string);
        pending.reject(payload.error);
      }
    };
    this.channel.addEventListener("message", listener);
    this.detach = () => this.channel.removeEventListener("message", listener);
  }

  /** Answer a question the worker cannot answer itself; false when `name` is not one. */
  private answer(name: string | undefined, data: unknown): boolean {
    const question = data as
      | {
          request_id?: unknown;
          download_id?: unknown;
          url?: unknown;
          range?: unknown;
          mark?: unknown;
          origins?: unknown;
        }
      | undefined;
    const { request_id, download_id, url, range, mark, origins } = question ?? {};
    const reply = (result: string, value: Promise<object | undefined> | undefined): void => {
      const unavailable = { ok: false, error: "page fetch unavailable" };
      void Promise.resolve(value)
        .catch(() => undefined)
        .then((answered) =>
          this.post(result, { request_id, ...(answered === undefined ? unavailable : { ok: true, ...answered }) }),
        );
    };
    const isComplete = typeof request_id === "string" && typeof download_id === "string";
    switch (name) {
      case RELAY_MESSAGES.WorkerFetchTextRequest:
        if (isComplete && typeof url === "string") {
          reply(RELAY_MESSAGES.WorkerFetchTextResult, this.onFetchText?.({ download_id, url }));
        }
        return true;
      case RELAY_MESSAGES.WorkerFetchBytesRequest:
        if (isComplete && typeof url === "string") {
          reply(
            RELAY_MESSAGES.WorkerFetchBytesResult,
            this.onFetchBytes?.({ download_id, url, ...(typeof range === "string" ? { range } : {}) }),
          );
        }
        return true;
      case RELAY_MESSAGES.WorkerNextStopRequest:
        if (isComplete && typeof mark === "string") {
          reply(
            RELAY_MESSAGES.WorkerNextStopResult,
            this.onNextStop?.({ download_id, mark }).then((step) => ({ step })),
          );
        }
        return true;
      case RELAY_MESSAGES.WorkerHostsRequest:
        if (isComplete && Array.isArray(origins)) {
          const names = origins.filter((origin): origin is string => typeof origin === "string");
          reply(
            RELAY_MESSAGES.WorkerHostsResult,
            this.onPrepareHosts?.({ download_id, origins: names }).then(() => ({})),
          );
        }
        return true;
      default:
        return false;
    }
  }
}

/** Worker payloads may be plain objects or serde-tagged; accept both. */
function unwrapMaybeSerde(data: unknown): unknown {
  if (data && typeof data === "object" && "__serde_tag" in (data as Record<string, unknown>)) {
    return decode(data);
  }
  return data;
}

/** Convenience factory that opens the shared worker channel. */
export function createWorkerChannel(open: (name: string) => BroadcastChannelLike): BroadcastChannelLike {
  return open(WORKER_SERVICE_CHANNEL);
}
