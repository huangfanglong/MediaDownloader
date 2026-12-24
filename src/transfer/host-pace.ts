/**
 * How fast one server may be asked, learned from its refusals (HTTP 429).
 *
 * Most servers take whatever a download asks for, and then this does nothing. Others refuse requests
 * for one of two reasons. Too many at once shows right away, and running fewer helps. Too many in
 * some time shows only later, and one refusal does not tell whether the server just counts them, so
 * many a minute, or locks out everybody who is too fast. Going on at half the pace is right for both:
 * the first kind still accepts as many in the same time, and the second has no reason to refuse again.
 *
 * All downloads from a server share its pace, because it counts their requests together as well.
 */

/** A refusal before this many requests were accepted is about how many ran at once. */
const FEW = 10;
/** Starts of requests that tell how fast they were made. A longer gap is a break, not a pace. */
const MEASURED_STARTS = 20;
const BREAK_MS = 10_000;

/** The pauses double up to this multiple of the first one ... */
const LONGEST_DOUBLED = 4;
/** ... and then stay at this share of the time waited so far, which is how late the end is noticed. */
const LATEST = 1 / 6;
const MAX_PAUSE_MS = 60_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** In first pauses: ten minutes. Servers that lock clients out mostly do so for a few minutes. */
const PATIENCE = 600;

/** One step faster, and how long the pace has to be fine before that is tried. */
const FASTER = 0.8;
const HESITATION_MS = 30_000;
/** Accepted requests before one more at a time is tried. */
const LANE_STREAK = 30;

/** Break after which a server that nothing is known about does not count earlier requests any more. */
const DEFAULT_WINDOW_MS = 60_000;
/** Break after which everything learned about a server is forgotten. */
const FORGET_AFTER_MS = 10 * 60_000;

/** Permission to make one request. */
export interface Turn {
  readonly startedAt: number;
  /** Counts the pauses, to tell requests from before the latest one apart. */
  readonly era: number;
}

/** A download that uses the server. */
export interface PaceGuest {
  /** Requests it still has to finish. */
  remaining: () => number;
  /** The server refuses requests, and a pause begins. */
  onPause: () => void;
}

export interface HostPaceOptions {
  /** The first pause after a refusal. */
  baseDelayMs?: number;
  /** Takes a sentence about what was learned when the server accepts requests again. */
  onLearned?: (summary: string) => void;
}

interface Refusals {
  /** When they began. */
  since: number;
  pauses: number;
  /** Requests running at that moment, and how many of them were accepted after all. */
  width: number;
  survivors: number;
  /** Average time between two requests before that. */
  gapMs: number;
  /** A 403 can mean the same as a 429, but nothing is learned from it alone. */
  isCertain: boolean;
}

const seconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

export class HostPace {
  private readonly guests = new Set<PaceGuest>();
  /** Takes a turn, or nothing when waiting has become pointless. */
  private readonly queue: Array<(turn?: Turn) => void> = [];
  private readonly running = new Set<Turn>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private era = 0;
  private nextAt = 0;
  /** End of the latest pause, which outlasts the download that caused it. */
  private pausedUntil = 0;
  private starts: number[] = [];

  private refusals: Refusals | undefined;
  /** Requests accepted in one go since the last refusal or a long break, and whether they were slowed. */
  private run = { since: 0, accepted: 0, isSlowed: false };
  /** What the server accepted at full speed before it refused. */
  private quota = Number.POSITIVE_INFINITY;
  private windowMs = DEFAULT_WINDOW_MS;

  /** Least time between two requests while they do not fit into the quota. */
  private gapMs = 0;
  private gapSince = 0;
  private hesitationMs = HESITATION_MS;
  private lastRefusedMs = 0;

  /** Most requests at once. */
  private lanes = Number.POSITIVE_INFINITY;
  private laneStreak = LANE_STREAK;
  /** Accepted since more than before may run at once. */
  private sinceWider = 0;
  private wasCrowded = false;
  private recovering = 0;

  constructor(private readonly options: HostPaceOptions = {}) {}

  /** Shortly after a refusal, a server may refuse with other codes, too. */
  get isRecovering(): boolean {
    return this.refusals !== undefined || this.recovering > 0;
  }

  /** Take part; call the result when the download is over. */
  join(guest: PaceGuest): () => void {
    this.guests.add(guest);
    this.sinceWider = 0;
    if (Date.now() < this.pausedUntil) guest.onPause();
    return () => {
      this.guests.delete(guest);
      // Nobody is waiting any more, so how long the refusals last remains unknown.
      if (this.guests.size === 0) this.refusals = undefined;
    };
  }

  /** Wait until the next request may be made; undefined when `signal` ended that. */
  enter(signal: AbortSignal): Promise<Turn | undefined> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(undefined);
      const finish = (turn?: Turn): void => {
        signal.removeEventListener("abort", giveUp);
        resolve(turn);
      };
      const giveUp = (): void => {
        this.queue.splice(this.queue.indexOf(finish), 1);
        finish();
      };
      signal.addEventListener("abort", giveUp, { once: true });
      this.queue.push(finish);
      this.admit();
    });
  }

  /** The request is over, whatever became of it. */
  leave(turn: Turn): void {
    this.running.delete(turn);
    this.admit();
  }

  accept(turn: Turn): void {
    if (this.refusals !== undefined) {
      if (turn.era < this.era) {
        // It was running already when the refusals began, so it is no sign of their end.
        this.refusals.survivors += 1;
        this.run.accepted += 1;
        return;
      }
      this.goOn(this.refusals, turn.startedAt);
    }
    this.run.accepted += 1;
    this.sinceWider += 1;
    this.recovering = Math.max(0, this.recovering - 1);
    this.tryFaster();
  }

  /**
   * The server refused the request. It is to be repeated after another `enter`, unless this returns
   * false: then nothing has been accepted for so long that waiting any longer makes no sense.
   */
  refuse(turn: Turn, options: { retryAfterMs?: number; isCertain: boolean }): boolean {
    const now = Date.now();
    const askedMs = Math.min(MAX_RETRY_AFTER_MS, options.retryAfterMs ?? 0);
    if (turn.era < this.era) {
      // A request from before the pause: the pause takes care of it as well. Once later requests
      // have been accepted, how long this one was told to wait no longer matters.
      if (this.refusals !== undefined) this.pausedUntil = Math.max(this.pausedUntil, now + askedMs);
      return true;
    }
    this.refusals ??= {
      since: now,
      pauses: 0,
      width: this.running.size,
      survivors: 0,
      gapMs: this.measuredGapMs(),
      isCertain: false,
    };
    const { refusals } = this;
    const baseMs = this.options.baseDelayMs ?? 1_000;
    const waitedMs = now - refusals.since;
    if (waitedMs > PATIENCE * baseMs) return false;
    refusals.isCertain ||= options.isCertain;
    const growingMs = Math.max(baseMs * Math.min(LONGEST_DOUBLED, 2 ** refusals.pauses), waitedMs * LATEST);
    refusals.pauses += 1;
    this.era += 1;
    this.pausedUntil = now + Math.max(askedMs, Math.min(MAX_PAUSE_MS, growingMs));
    for (const { onPause } of this.guests) onPause();
    return true;
  }

  private admit(): void {
    clearTimeout(this.timer);
    while (this.queue.length > 0) {
      // While requests are refused, a single one finds out when that is over.
      const isFull =
        this.refusals === undefined
          ? this.running.size >= this.lanes
          : [...this.running].some(({ era }) => era === this.era);
      if (isFull) return;
      const now = Date.now();
      const startsAt = Math.max(this.nextAt, this.pausedUntil);
      if (now < startsAt) {
        this.timer = setTimeout(() => this.admit(), startsAt - now);
        return;
      }
      this.noteStart(now);
      if (this.gapMs > 0 && !this.fits()) {
        this.nextAt = now + this.gapMs;
        this.run.isSlowed = true;
      }
      const turn = { startedAt: now, era: this.era };
      this.running.add(turn);
      this.queue.shift()?.(turn);
    }
  }

  private noteStart(now: number): void {
    const breakMs = now - (this.starts.at(-1) ?? 0);
    if (breakMs > BREAK_MS) this.starts = [];
    this.starts.push(now);
    if (this.starts.length > MEASURED_STARTS) this.starts.shift();
    if (this.refusals !== undefined || breakMs <= this.windowMs) return;
    this.run = { since: now, accepted: 0, isSlowed: false };
    if (breakMs <= FORGET_AFTER_MS) return;
    this.quota = Number.POSITIVE_INFINITY;
    this.gapMs = 0;
    this.hesitationMs = HESITATION_MS;
    this.lanes = Number.POSITIVE_INFINITY;
    this.laneStreak = LANE_STREAK;
    this.wasCrowded = false;
  }

  /** The time between two starts, on average. Lanes often start together, so whole groups count. */
  private measuredGapMs(): number {
    const [first = 0] = this.starts;
    const later = this.starts.filter((start) => start > first);
    return ((later.at(-1) ?? Number.POSITIVE_INFINITY) - first) / Math.max(1, later.length);
  }

  private remaining(): number {
    return [...this.guests].reduce((sum, guest) => sum + guest.remaining(), 0);
  }

  /** What is left is little enough to be accepted in one go, so there is no need to be slow. */
  private fits(): boolean {
    return this.run.accepted + this.remaining() <= this.quota * 0.9;
  }

  /** The server accepts requests again. */
  private goOn(refusals: Refusals, now: number): void {
    this.refusals = undefined;
    if (!refusals.isCertain) return;
    const { since, accepted, isSlowed } = this.run;
    const ranMs = refusals.since - since;
    const refusedMs = now - refusals.since;
    const isCrowd = this.sinceWider < FEW && refusals.width > 1;
    this.run = { since: now, accepted: 0, isSlowed: false };
    this.starts = [now];
    this.sinceWider = 0;
    this.recovering = FEW;
    if (accepted === 0) {
      // Something else had used up the limit, so nothing is known about it.
    } else if (isCrowd) {
      // Once can be a coincidence. A limit that comes back is there to stay.
      if (this.wasCrowded) {
        this.lanes = Math.max(1, refusals.survivors);
        this.laneStreak *= 2;
      }
      this.wasCrowded = true;
    } else {
      // A run at full speed shows how much fits into one, a slowed one whether that was slow enough.
      if (isSlowed) {
        this.hesitationMs *= 2;
        this.quota = Math.min(this.quota, accepted);
      } else {
        this.quota = accepted;
        this.windowMs = Math.min(MAX_RETRY_AFTER_MS, Math.max(BREAK_MS, ranMs + refusedMs));
      }
      if (isSlowed || this.gapMs === 0) {
        // Never slower than what the server has let through on average, pauses included.
        const averageMs = (ranMs + refusedMs) / Math.max(1, accepted);
        this.gapMs = Math.min(2 * refusals.gapMs, averageMs);
      }
      this.gapSince = now;
      this.lastRefusedMs = refusedMs;
    }
    this.options.onLearned?.(
      `refused requests for ${seconds(refusedMs)} after accepting ${accepted} in ${seconds(ranMs)}; ` +
        `${this.remaining()} to go, continuing ${this.describePace()}`,
    );
  }

  private describePace(): string {
    if (Number.isFinite(this.lanes)) return `with up to ${this.lanes} at a time`;
    if (this.gapMs === 0) return "as before";
    return this.fits()
      ? "at full speed, because the rest should fit"
      : `with up to ${(1000 / this.gapMs).toFixed(1)} a second`;
  }

  private tryFaster(): void {
    if (this.sinceWider >= this.laneStreak && Number.isFinite(this.lanes)) {
      this.lanes += 1;
      this.sinceWider = 0;
    }
    const now = Date.now();
    if (this.gapMs === 0 || now - this.gapSince < this.hesitationMs) return;
    // Another refusal has to be worth the risk: a step must save more time than the last one cost.
    if (this.remaining() * this.gapMs * (1 - FASTER) <= this.lastRefusedMs) return;
    this.gapMs *= FASTER;
    this.gapSince = now;
  }
}
