/**
 * Notices requests that hang, so that they can be made again.
 *
 * A server can accept a request and never answer it, or send the answer a few bytes at a time, and
 * the browser waits for both without limit. A download has only a few requests running at once:
 * each one that hung made it slower, and once all of them did it stood still until the server hung
 * up, often minutes later.
 *
 * What is too long differs from host to host, so requests are measured against the others of the
 * same download. One is given up when it takes several times as long as they usually do and gets far
 * less data than they are getting right now. When hardly anything gets through at all, it is the
 * server that is slow and not a single request: then only the newest one is made again now and then,
 * to see whether that helps, while the others keep waiting.
 */
import { err, type Result } from "../core/option.js";
import { stalledError, type RetryError } from "./retry.js";

/** No request is given up sooner. Every other time in here is a multiple of it. */
const MIN_PATIENCE_MS = 5_000;
/** How often the requests are looked at during that time, which is also the span of "right now". */
const LOOKS = 5;
/** Several times as long as usual ... */
const MUCH_LONGER = 4;
/** ... and far less data than the others. */
const FAR_LESS = 8;
/** Patience as long as nothing has arrived that could say what is usual (30 s). */
const UNKNOWN_HOST = 6;
/** The patience doubles with every attempt, up to here (60 s). */
const LONGEST = 12;
/** The same while nothing arrives at all but older requests keep waiting anyway (20 s). */
const LONGEST_IN_SILENCE = 4;
/** Finished pieces that tell what is usual. */
const REMEMBERED = 9;

export interface WatchedRequest {
  /** Ends the request when it is given up. */
  signal: AbortSignal;
  /** Takes how much of the body has arrived so far. */
  onBytes: (received: number) => void;
  /** Say that this request must not be given up, because nothing could take its place. */
  keep: () => void;
}

export interface StallWatchOptions {
  /** Measure a long body in pieces of this size, each like a request of its own. */
  pieceBytes?: number;
  /** Nothing has been arriving for a while. Called once every time that begins. */
  onSilence?: () => void;
}

/** An amount that only grows, and what it was at the last looks. */
class Meter {
  total = 0;
  private readonly before = [0];

  /** Growth since the oldest remembered look. */
  get lately(): number {
    return this.total - (this.before[0] ?? 0);
  }

  look(): void {
    this.before.push(this.total);
    if (this.before.length > LOOKS) this.before.shift();
  }
}

interface Running {
  controller: AbortController;
  /** How often the same piece was given up before. */
  tries: number;
  /** Start of the current piece, in time and in the body. */
  since: number;
  offset: number;
  bytes: Meter;
  isKept: boolean;
  givenUp?: RetryError;
}

function median(values: readonly number[]): number | undefined {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

export class StallWatch {
  /** Pieces that arrived completely. */
  completed = 0;
  /** In the order they were started. */
  private readonly running = new Set<Running>();
  private readonly finished: Array<{ ms: number; bytes: number }> = [];
  private bytes = new Meter();
  /** Since when nothing has arrived, and whether that was reported. */
  private silentSince = 0;
  private isSilent = false;
  /** When a request was last given up because of the server; the next one has to be newer. */
  private triedAgainAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: StallWatchOptions = {}) {}

  /**
   * Make a request that is given up when it hangs, whether it then reports an error or throws one.
   * The result is `stalled` in that case, and the caller decides about asking again; `tries` says
   * how often this one was given up already.
   */
  async run<T>(
    tries: number,
    request: (watched: WatchedRequest) => Promise<Result<T, RetryError>>,
  ): Promise<Result<T, RetryError>> {
    const own: Running = {
      controller: new AbortController(),
      tries,
      since: Date.now(),
      offset: 0,
      bytes: new Meter(),
      isKept: false,
    };
    if (this.running.size === 0) {
      this.bytes = new Meter();
      // Repeating a request does not end the silence that made it necessary.
      if (tries === 0) this.silentSince = own.since;
      this.timer = setInterval(() => this.look(), MIN_PATIENCE_MS / LOOKS);
    }
    this.running.add(own);
    try {
      const result = await request({
        signal: own.controller.signal,
        onBytes: (received) => this.receive(own, received),
        keep: () => {
          own.isKept = true;
        },
      });
      if (result.tag === "Ok") this.finishPiece(own);
      else if (own.givenUp !== undefined) return err(own.givenUp);
      this.isSilent = false;
      return result;
    } catch (error) {
      if (own.givenUp !== undefined) return err(own.givenUp);
      throw error;
    } finally {
      this.running.delete(own);
      if (this.running.size === 0) clearInterval(this.timer);
    }
  }

  private receive(request: Running, received: number): void {
    const fresh = received - request.offset - request.bytes.total;
    if (fresh <= 0) return;
    request.bytes.total += fresh;
    this.bytes.total += fresh;
    this.silentSince = Date.now();
    this.isSilent = false;
    if (request.bytes.total >= (this.options.pieceBytes ?? Number.POSITIVE_INFINITY)) {
      this.finishPiece(request);
      Object.assign(request, { tries: 0, since: Date.now(), offset: received, bytes: new Meter() });
    }
  }

  private finishPiece(request: Running): void {
    this.completed += 1;
    this.remember(request);
  }

  private remember({ since, bytes }: Running): void {
    this.finished.push({ ms: Math.max(1, Date.now() - since), bytes: bytes.total });
    if (this.finished.length > REMEMBERED) this.finished.shift();
  }

  private look(): void {
    const now = Date.now();
    const usualMs = median(this.finished.map(({ ms }) => ms));
    const usualRate = median(this.finished.map(({ ms, bytes }) => bytes / ms)) ?? 0;
    const lately = this.bytes.lately;
    // Less than even one request gets normally.
    const isHostSlow = lately * FAR_LESS <= usualRate * MIN_PATIENCE_MS;
    const requests = [...this.running];
    const newest = requests.at(-1);

    for (const request of requests) {
      const own = request.bytes.lately;
      const others = Math.max(1, requests.length - 1);
      const isLeftBehind = isHostSlow
        ? request === newest && request.since >= this.triedAgainAt
        : own * FAR_LESS < (lately - own) / others;
      const waited = now - request.since;
      if (!isLeftBehind || request.isKept || waited < this.patience(request.tries, usualMs, lately === 0)) continue;
      if (isHostSlow) {
        this.triedAgainAt = now;
        // Should this be the new normal, it has to become the usual at some point.
        if (lately > 0) this.remember(request);
      }
      request.givenUp = stalledError(!isHostSlow ? "request" : lately > 0 ? "slowness" : "silence");
      request.controller.abort();
    }

    this.bytes.look();
    for (const request of requests) request.bytes.look();
    if (!this.isSilent && now - this.silentSince >= MIN_PATIENCE_MS) {
      this.isSilent = true;
      this.options.onSilence?.();
    }
  }

  private patience(tries: number, usualMs: number | undefined, isSilent: boolean): number {
    // A server may need long before its first answer, and then it always does.
    if (usualMs === undefined) return MIN_PATIENCE_MS * UNKNOWN_HOST * 2 ** tries;
    const first = Math.max(MIN_PATIENCE_MS, usualMs * MUCH_LONGER);
    const longest = MIN_PATIENCE_MS * (isSilent && this.running.size > 1 ? LONGEST_IN_SILENCE : LONGEST);
    return Math.max(first, Math.min(first * 2 ** tries, longest));
  }
}
