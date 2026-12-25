/**
 * One file over as many connections as it takes.
 *
 * A direct download used to be a single request from start to end. When its connection broke or hung,
 * everything received so far was thrown away, however much that was. Now the rest is requested from
 * where the last connection stopped, as long as the server still offers the same file.
 */
import { ok, err, type Result } from "../core/option.js";
import type { WaitReason } from "../core/types.js";
import { fetchBytes, type FetchInitLike, type FetchLike, type FetchResponseLike } from "./fetch.js";
import { Outage } from "./outage.js";
import { parseContentRange } from "./range-integrity.js";
import { disconnectedError, isConnectionError, otherError, readError, type RetryError } from "./retry.js";
import { StallWatch } from "./stall-watch.js";

/** A long body is measured in pieces of this size when looking for a connection that hangs. */
const PIECE_BYTES = 1024 * 1024;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export interface ResumableOptions {
  signal?: AbortSignal;
  /** Takes the file in order, every byte once. */
  onChunk: (chunk: Uint8Array) => void | Promise<void>;
  onTotalSize?: (totalBytes: number) => void;
  /** Nothing is arriving at the moment. */
  onWaiting?: (reason: WaitReason) => void;
  /** Other files of the download are there already, so wait for a connection from the first byte on. */
  isUnderway?: boolean;
}

/** What a response says about the file it belongs to. */
interface Offer {
  /** Offset of its first byte; undefined when a partial response does not tell. */
  start?: number;
  total?: number;
  etag?: string;
  modified?: string;
  /** Compressed on the way: offsets and sizes do not count the bytes we receive. */
  isEncoded: boolean;
  offersRanges: boolean;
}

function offerOf(response: FetchResponseLike): Offer {
  const header = (name: string): string | undefined => response.headers?.get(name) ?? undefined;
  const isPartial = response.status === 206;
  const range = parseContentRange(header("content-range") ?? "");
  const isEncoded = !/^(?:identity)?$/iu.test(header("content-encoding") ?? "");
  const total = isPartial ? range?.total : Number(header("content-length") ?? Number.NaN);
  return {
    start: isPartial ? range?.start : 0,
    ...(total !== undefined && total > 0 && !isEncoded ? { total } : {}),
    etag: header("etag"),
    modified: header("last-modified"),
    isEncoded,
    offersRanges: isPartial || /\bbytes\b/iu.test(header("accept-ranges") ?? ""),
  };
}

/** True when `next` goes on with `file` at `offset`. */
function continues(file: Offer, next: Offer, offset: number): boolean {
  if (next.start !== offset) return false;
  if (file.total !== undefined && next.total !== undefined && file.total !== next.total) return false;
  // Servers of one CDN can disagree about one of the two, but not about both.
  const marks = [[file.etag, next.etag], [file.modified, next.modified]].filter(
    ([before, now]) => before !== undefined && now !== undefined,
  );
  return marks.length === 0 || marks.some(([before, now]) => before === now);
}

/** Errors that the next connection would run into as well. */
function isFinal({ kind, status = 0 }: RetryError): boolean {
  if (kind === "http") return status < 500 && ![408, 425, 429].includes(status);
  return kind === "aborted" || kind === "refused" || kind === "too_large";
}

/**
 * Download `url` to its end. As long as nothing of the download has arrived, errors are left to the
 * caller, who may know another way to ask for the file.
 */
export async function fetchResumable(
  fetchImpl: FetchLike,
  url: string,
  init: FetchInitLike,
  options: ResumableOptions,
): Promise<Result<{ receivedBytes: number }, RetryError>> {
  const { signal, onChunk, onTotalSize, onWaiting, isUnderway = false } = options;
  const watch = new StallWatch({ pieceBytes: PIECE_BYTES, onSilence: () => onWaiting?.("no_answer") });
  const outage = new Outage(onWaiting);
  let file: Offer | undefined;
  let canContinue = false;
  let received = 0;
  let stalls = 0;

  for (;;) {
    const from = received;
    const piecesBefore = watch.completed;
    const result = await watch.run(stalls, (watched) =>
      fetchBytes(
        fetchImpl,
        url,
        { ...init, signal: watched.signal, ...(from > 0 ? { range: `bytes=${from}-` } : {}) },
        {
          signal,
          redirect: "error",
          timeoutMs: Number.POSITIVE_INFINITY,
          onTotalSize,
          onBytes: watched.onBytes,
          onChunk: async (chunk) => {
            await onChunk(chunk);
            received += chunk.byteLength;
          },
          onResponse: (response) => {
            const offer = offerOf(response);
            if (from === 0 || file === undefined) file = offer;
            canContinue = !offer.isEncoded && continues(file, offer, from);
            if (from > 0 && !canContinue) {
              return otherError("the connection broke, and the server cannot continue this file");
            }
            // The first response does not always tell the size; without it a short file looks complete.
            file.total ??= offer.total;
            // Slow or not, this connection is the only one that can deliver the file.
            if (!canContinue || !offer.offersRanges) watched.keep();
            return undefined;
          },
        },
      ),
    );
    const total = file?.total;
    if (total !== undefined && received > total) {
      return err(otherError(`the server sent ${received} bytes of a file that has ${total}`));
    }
    if (result.tag === "Ok" && (total === undefined || received === total)) return ok({ receivedBytes: received });

    const error = result.tag === "Err" ? result.error : readError(`the response ended at ${received} of ${total} bytes`);
    if (error.kind === "stalled") {
      stalls = watch.completed > piecesBefore ? 1 : stalls + 1;
      continue;
    }
    if (received > from) outage.end();
    const mayGoOn = received === 0 ? isUnderway && isConnectionError(error) : canContinue && !isFinal(error);
    if (!mayGoOn) return err(error);
    const isAskedAgain = await outage.wait(signal, {
      atLeastMs: Math.min(error.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS),
      reason: error.status === 429 ? "rate_limit" : "no_connection",
    });
    if (!isAskedAgain) return err(error.kind === "http" ? error : disconnectedError());
  }
}
