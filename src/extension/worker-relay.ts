/**
 * Downloads whose bytes the download worker does not fetch itself.
 *
 * Some hosts refuse the offscreen worker but answer this service worker (bounded ranges) or the
 * page. In both cases somebody else reads the media and streams it into the worker, which only
 * stages it.
 */
import { WAIT_REASONS, type DownloadPlan, type DownloadProgress, type TransferOutcome, type WaitReason } from "../core/types.js";
import { IN_PROGRESS_PERCENT_MAX, percentFromBytes } from "../core/progress.js";
import type { Result } from "../core/option.js";
import { Channel } from "../protocol/channels.js";
import { RELAY_MESSAGES } from "../protocol/rebuild-messages.js";
import { checkedFetch, MAX_REDIRECTS, TOO_MANY_REDIRECTS } from "../transfer/checked-fetch.js";
import { headersForPlan, scopedHeadersFor, type FetchLike } from "../transfer/fetch.js";
import { Outage } from "../transfer/outage.js";
import { checkRangeResponse } from "../transfer/range-integrity.js";
import { declaredSize, fetchPart } from "../transfer/ranged.js";
import { PAGE_GONE, isPageRelayEligible } from "../transfer/relay-policy.js";
import { markOf } from "../transfer/request-mark.js";
import { CONNECTION_LOST, isConnectionError } from "../transfer/retry.js";
import { StallWatch } from "../transfer/stall-watch.js";
import type { BrowserGateway, Envelope } from "./gateways.js";
import type { Redirects } from "./redirects.js";
import { SilenceTimer } from "./silence-timer.js";
import { workerErrorMessage, type WorkerClient } from "./worker-client.js";

export interface WorkerRelayDeps {
  runtime: Pick<BrowserGateway["runtime"], "sendToTab">;
  worker: WorkerClient;
  fetchImpl: FetchLike;
  redirects: Pick<Redirects, "addressForPage" | "next">;
  onProgress: (downloadId: string, progress: DownloadProgress) => void;
}

/** Messages a page sends while it streams; each is answered with a verdict. */
const RELAY_STREAM_MESSAGES: ReadonlySet<string> = new Set([
  RELAY_MESSAGES.MediaStreamChunk,
  RELAY_MESSAGES.MediaStreamWaiting,
  RELAY_MESSAGES.MediaStreamEnd,
  RELAY_MESSAGES.MediaStreamError,
]);

export const isRelayStreamMessage = (name: string | undefined): boolean =>
  name !== undefined && RELAY_STREAM_MESSAGES.has(name);

interface PageRequest {
  downloadId: string;
  tabId?: number;
  frameId?: number;
  /** The server wants the page to go somewhere else, which has to be checked first. */
  isLost?: boolean;
  /** Everything has been handed over; the page is not needed any more. */
  isComplete?: boolean;
  /** What went wrong in the page. */
  error?: string;
  /** Called with every message: the page is still at work. */
  onSign?: () => void;
}

/** A page that says nothing for this long will not go on. It reports even while it waits. */
const PAGE_SILENCE_MS = 30 * 60_000;

export class WorkerRelay {
  /** Page request id -> the download it feeds and the frame that may feed it. */
  private readonly requests = new Map<string, PageRequest>();

  constructor(private readonly deps: WorkerRelayDeps) {}

  /**
   * Take one message of a page's stream. True means its content was consumed; a producer stops when
   * it is not (unknown or ended request, another tab or frame, malformed data).
   */
  accept(envelope: Envelope, sender: { tab?: { id?: number }; frameId?: number }): boolean {
    const payload = envelope.msg.data as
      | { request_id?: unknown; data?: unknown; total?: unknown; error?: unknown; lost?: unknown; reason?: unknown }
      | undefined;
    if (typeof payload?.request_id !== "string") return false;
    const request = this.requests.get(payload.request_id);
    if (
      request === undefined ||
      (request.tabId !== undefined && request.tabId !== sender.tab?.id) ||
      (request.frameId !== undefined && request.frameId !== (sender.frameId ?? 0))
    ) {
      return false;
    }
    const { worker } = this.deps;
    request.onSign?.();
    switch (envelope.msg.name) {
      case RELAY_MESSAGES.MediaStreamChunk: {
        if (typeof payload.data !== "string") return false;
        const { total } = payload;
        worker.sendRelayChunk(
          request.downloadId,
          base64ToBytes(payload.data),
          typeof total === "number" && Number.isFinite(total) && total > 0 ? total : undefined,
        );
        return true;
      }
      case RELAY_MESSAGES.MediaStreamWaiting: {
        const waiting = WAIT_REASONS.find((reason) => reason === payload.reason);
        if (waiting === undefined) return false;
        this.deps.onProgress(request.downloadId, { status: "downloading", waiting });
        return true;
      }
      case RELAY_MESSAGES.MediaStreamEnd:
        request.isComplete = true;
        worker.endRelay(request.downloadId);
        return true;
      case RELAY_MESSAGES.MediaStreamError:
        console.warn("[media-downloader] page relay failed", payload.error);
        request.isLost = payload.lost === true;
        if (typeof payload.error === "string") request.error = payload.error.replace(/^Error: /u, "").slice(0, 200);
        this.requests.delete(payload.request_id);
        worker.abortRelay(request.downloadId);
        return true;
      default:
        return false;
    }
  }

  /** Close every page relay feeding this download; the producer is rejected on its next chunk. */
  stop(downloadId: string): void {
    for (const [requestId, entry] of [...this.requests]) {
      if (entry.downloadId !== downloadId) continue;
      this.requests.delete(requestId);
      this.deps.worker.abortRelay(downloadId);
    }
  }

  /**
   * Ask the content script to fetch the media in the page context and stream it to the worker.
   * Used when the CDN rejects extension-initiated requests (live YouTube 403).
   *
   * The page does not follow redirects by itself. Each stop is a relay of its own, started once the
   * address has been checked.
   */
  async fetchInPage(
    plan: DownloadPlan,
    tabId: number,
    frameId: number,
  ): Promise<Result<TransferOutcome, string>> {
    if (!isPageRelayEligible(plan)) {
      return { tag: "Err", error: "page relay supports only single-source progressive downloads" };
    }
    let { url } = plan;
    for (let hop = 0; ; hop += 1) {
      const address = this.deps.redirects.addressForPage(url);
      const request: PageRequest = { downloadId: plan.download_id, tabId, frameId };
      const relayed = await this.relayOnce(plan, address, request, tabId, frameId);
      if (relayed.tag === "Ok" || request.isLost !== true) return relayed;
      const step = await this.deps.redirects.next(markOf(address));
      if (step.kind === "none") return relayed;
      if (step.kind === "refused") return { tag: "Err", error: step.error };
      if (hop >= MAX_REDIRECTS) return { tag: "Err", error: TOO_MANY_REDIRECTS };
      url = new URL(step.url);
    }
  }

  private async relayOnce(
    plan: DownloadPlan,
    address: string,
    request: PageRequest,
    tabId: number,
    frameId: number,
  ): Promise<Result<TransferOutcome, string>> {
    const requestId = crypto.randomUUID();
    this.requests.set(requestId, request);
    let completion: Promise<TransferOutcome>;
    try {
      completion = (
        await this.open(plan, (progress) => {
          // The worker goes on when the page is done: it may still have to convert the file.
          request.onSign?.();
          this.deps.onProgress(plan.download_id, progress);
        })
      ).completion;
    } catch (error) {
      this.requests.delete(requestId);
      return { tag: "Err", error: workerErrorMessage(error) };
    }
    completion.catch(() => undefined);
    const silence = new SilenceTimer(PAGE_SILENCE_MS, () => {
      request.error = "The page stopped sending the file";
      console.warn("[media-downloader] page relay:", request.error);
      this.requests.delete(requestId);
      this.deps.worker.cancel(plan.download_id);
      this.deps.worker.abortRelay(plan.download_id);
    });
    request.onSign = () => silence.touch();
    /** Only ever fails, and only when the page is gone before it has handed over everything. */
    const pageGone = new Promise<never>((_, reject) => {
      this.deps.runtime
        .sendToTab(
          tabId,
          {
            msg: {
              name: RELAY_MESSAGES.MediaStreamRequest,
              data: { request_id: requestId, url: address },
            },
            channel: Channel.FromServiceToInjected,
          },
          { frameId },
        )
        .catch((error: unknown) => {
          if (request.isComplete === true) return;
          console.warn("[media-downloader] the page is gone:", workerErrorMessage(error));
          reject(new Error(PAGE_GONE));
        });
    });
    try {
      const outcome = await Promise.race([completion, pageGone]);
      return { tag: "Ok", value: outcome };
    } catch (error) {
      // A lost request has closed its relay already. Closing it again would reach the worker late
      // and end the relay of the next stop instead.
      if (request.isLost !== true) {
        this.deps.worker.cancel(plan.download_id);
        this.deps.worker.abortRelay(plan.download_id);
      }
      return { tag: "Err", error: request.error ?? workerErrorMessage(error) };
    } finally {
      silence.stop();
      this.requests.delete(requestId);
    }
  }

  /**
   * Download a signed googlevideo URL with bounded range requests **from the service worker** and
   * stream the bytes into the download worker for staging.
   *
   * Live E2E: the same URL returns 206 from the service worker / extension pages / page context,
   * but 403 when fetched by the offscreen worker for the real plan. The CDN accepts the
   * service-worker request, and the worker is only needed for OPFS staging, so fetch here and
   * reuse the existing relay protocol.
   *
   * The loop honours the download's abort signal: a cancel stops before the next request, the
   * in-flight one is aborted through `fetchBytes`, and the worker relay is aborted so its staging
   * file is removed immediately instead of after the whole object has been fetched.
   */
  async fetchInRanges(
    plan: DownloadPlan,
    signal: AbortSignal,
  ): Promise<Result<TransferOutcome, string>> {
    let completion: Promise<TransferOutcome>;
    try {
      completion = (
        await this.open(plan, (progress) => {
          // What is fetched is reported below; this is about what the worker does with it afterwards.
          if (progress.status === "finalizing") this.deps.onProgress(plan.download_id, progress);
        })
      ).completion;
    } catch (error) {
      return { tag: "Err", error: workerErrorMessage(error) };
    }
    /** Set when the worker cannot use the file, so that the rest of it is not fetched for nothing. */
    let refusal: string | undefined;
    completion.catch((error: unknown) => {
      refusal = workerErrorMessage(error);
    });
    const chunkSize = 2 * 1024 * 1024;
    const total = declaredSize(plan.url);
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== ""
        ? plan.headers_origin
        : plan.url.origin;
    const scopedHeaders = scopedHeadersFor(plan.url.href, captureOrigin, headersForPlan(plan.headers));
    const fetchImpl = checkedFetch(this.deps.fetchImpl, (mark) => this.deps.redirects.next(mark));
    let offset = 0;
    let finished = false;
    const reportWaiting = (waiting: WaitReason): void => {
      this.deps.onProgress(plan.download_id, { status: "downloading", fetched_bytes_count: offset, waiting });
    };
    const watch = new StallWatch({ onSilence: () => reportWaiting("no_answer") });
    const outage = new Outage(reportWaiting);
    try {
      for (let attempt = 0; attempt < 20000; attempt += 1) {
        if (signal.aborted) return { tag: "Err", error: "user_abort" };
        if (refusal !== undefined) return { tag: "Err", error: refusal };
        if (total !== undefined && offset >= total) break;
        const end = offset + chunkSize - 1;
        const fetched = await fetchPart(
          watch,
          fetchImpl,
          plan.url.href,
          { headers: scopedHeaders, range: `bytes=${offset}-${end}` },
          // A later chunk can never legitimately exceed the requested range, so cap what is read
          // into memory before the integrity check can reject it.
          { signal, redirect: "error", ...(offset > 0 ? { maxBytes: chunkSize } : {}) },
        );
        if (fetched.tag === "Err") {
          // An abort is the user cancelling, not a CDN failure; report it structurally so the
          // caller does not retry it through the page relay.
          if (fetched.error.kind === "aborted" || signal.aborted) {
            return { tag: "Err", error: "user_abort" };
          }
          if (offset > 0 && isConnectionError(fetched.error)) {
            if (await outage.wait(signal)) continue;
            return { tag: "Err", error: CONNECTION_LOST };
          }
          const status = fetched.error.status !== undefined ? ` ${fetched.error.status}` : "";
          return {
            tag: "Err",
            error: `${fetched.error.kind}${status}: ${fetched.error.message ?? "download failed"} range=${offset}-${end} headers=[${[...scopedHeaders.keys()].join(",")}] (${plan.url.href})`,
          };
        }
        outage.end();
        const bytes = fetched.value.bytes;
        if (bytes.byteLength === 0) break;
        // Do not hand the worker another chunk once the cancel landed mid-fetch.
        if (signal.aborted) return { tag: "Err", error: "user_abort" };
        // A repeated or misaddressed body would be staged into a corrupt file and reported as a
        // finished download, so reject it before it reaches the relay.
        const verdict = checkRangeResponse({
          requestedOffset: offset,
          requestedLength: chunkSize,
          status: fetched.value.status,
          bodyLength: bytes.byteLength,
          contentRange: fetched.value.headers?.get("content-range") ?? null,
          ...(total === undefined ? {} : { declaredTotal: total }),
        });
        if (verdict.tag === "Err") {
          return { tag: "Err", error: `range response rejected: ${verdict.reason}` };
        }
        this.deps.worker.sendRelayChunk(plan.download_id, bytes, total);
        offset += bytes.byteLength;
        if (total !== undefined) {
          // The panel renders 0..100; keep the last chunk at 99 so it cannot claim completion
          // before the file is saved (core/progress.ts documents the unit).
          const percent = percentFromBytes(offset, total, IN_PROGRESS_PERCENT_MAX);
          this.deps.onProgress(plan.download_id, {
            status: "downloading",
            fetched_bytes_count: offset,
            ...(percent !== undefined ? { percent: { is_known: true, value: percent } } : {}),
          });
        }
        if (verdict.kind === "whole-object") break;
        if (bytes.byteLength < chunkSize) break;
      }
      if (signal.aborted) return { tag: "Err", error: "user_abort" };
      // Never report success for fewer bytes than the URL advertised: a lying/shrunken object
      // would otherwise be saved as a silently truncated file.
      if (total !== undefined && offset < total) {
        return { tag: "Err", error: `ranged transfer ended early: ${offset} of ${total} bytes` };
      }
      this.deps.worker.endRelay(plan.download_id);
      finished = true;
      const outcome = await completion;
      return { tag: "Ok", value: outcome };
    } catch (error) {
      return { tag: "Err", error: workerErrorMessage(error) };
    } finally {
      if (!finished) {
        this.deps.worker.cancel(plan.download_id);
        this.deps.worker.abortRelay(plan.download_id);
      }
    }
  }

  /** Start a worker relay only after the worker exists and has received relay_start. */
  private async open(
    plan: DownloadPlan,
    onProgress?: (progress: DownloadProgress) => void,
  ): Promise<{ completion: Promise<TransferOutcome> }> {
    const worker = this.deps.worker as WorkerClient & {
      openStreamDownload?: (
        plan: DownloadPlan,
        onProgress?: (progress: DownloadProgress) => void,
      ) => Promise<{ completion: Promise<TransferOutcome> }>;
    };
    if (typeof worker.openStreamDownload === "function") {
      return worker.openStreamDownload(plan, onProgress);
    }
    return { completion: this.deps.worker.streamDownload(plan, onProgress) };
  }
}

/** Decode a relay chunk (base64 from the content script). */
function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
