/**
 * What a download does when it loses its connection: wait and ask again.
 *
 * Wi-Fi drops, a router restarts, a laptop is closed for a while. What has arrived by then is still
 * good, but it was thrown away within seconds, because every kind of download had its own idea of how
 * often to try. This is the one rule for all of them. It is for downloads that have received something:
 * before that nothing says that the server can be reached at all, and waiting would only hide the error.
 */
import type { WaitReason } from "../core/types.js";
import { sleepWithAbort } from "./retry.js";

/** Pauses before the next try; the last one repeats. */
const PAUSES_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000] as const;

/** Half an hour of pauses. They are counted instead of timed, because a computer may sleep meanwhile. */
const MAX_TRIES = 125;

export class Outage {
  private tries = 0;

  /** @param onWaiting called before every pause, so that the wait shows and counts as a sign of life. */
  constructor(private readonly onWaiting?: (reason: WaitReason) => void) {}

  /** Something arrived. */
  end(): void {
    this.tries = 0;
  }

  /** Wait before the next try; false when there have been enough of them. */
  async wait(
    signal?: AbortSignal,
    { atLeastMs = 0, reason = "no_connection" }: { atLeastMs?: number; reason?: WaitReason } = {},
  ): Promise<boolean> {
    if (this.tries >= MAX_TRIES) return false;
    const pause = Math.max(atLeastMs, PAUSES_MS[Math.min(this.tries, PAUSES_MS.length - 1)] ?? 0);
    this.tries += 1;
    if (pause > 0) this.onWaiting?.(reason);
    await sleepWithAbort(pause, signal);
    return true;
  }
}
