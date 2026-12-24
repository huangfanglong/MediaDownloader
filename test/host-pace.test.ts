/**
 * Going back to full speed after every pause ran into the same limit again and again, and every
 * download had to find out about it by itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostPace } from "../src/transfer/host-pace.js";

const SEGMENT_MS = 300;
const LANES = 4;
/** Requests per second of an unlimited download. */
const FULL_SPEED = (LANES * 1_000) / SEGMENT_MS;

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Says whether a request is accepted; `end` is called when an accepted one is over. */
interface Server {
  accepts: () => boolean;
  end?: () => void;
}

/** Accepts `count` requests in every `seconds`. */
const quota = (count: number, seconds: number): Server => {
  let since = 0;
  let used = 0;
  return {
    accepts: () => {
      if (Date.now() - since >= seconds * 1_000) {
        since = Date.now();
        used = 0;
      }
      return (used += 1) <= count;
    },
  };
};

/** Refuses everything for `lockedSeconds` after more than `count` requests in `seconds`. */
const lockout = (count: number, seconds: number, lockedSeconds: number): Server => {
  let log: number[] = [];
  let lockedUntil = 0;
  return {
    accepts: () => {
      const now = Date.now();
      if (now < lockedUntil) return false;
      log = [...log.filter((at) => now - at < seconds * 1_000), now];
      if (log.length <= count) return true;
      lockedUntil = now + lockedSeconds * 1_000;
      log = [];
      return false;
    },
  };
};

/** Lets `perSecond` requests through on average and up to `burst` in advance. */
const bucket = (perSecond: number, burst: number): Server => {
  let level = burst;
  let at = Date.now();
  return {
    accepts: () => {
      level = Math.min(burst, level + ((Date.now() - at) / 1_000) * perSecond);
      at = Date.now();
      if (level < 1) return false;
      level -= 1;
      return true;
    },
  };
};

/** Serves `count` requests at the same time. */
const crowd = (count: number): Server => {
  let active = 0;
  return {
    accepts: () => {
      if (active >= count) return false;
      active += 1;
      return true;
    },
    end: () => {
      active -= 1;
    },
  };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Download `count` segments in four lanes, the way the worker does. */
function start(pace: HostPace, server: Server, count: number) {
  const stats = { refused: 0, pauses: 0, seconds: Number.NaN, isComplete: false, wasMostAtOnce: 0 };
  const startedAt = Date.now();
  const over = new AbortController();
  let next = 0;
  let left = count;
  let active = 0;
  const leave = pace.join({ remaining: () => left, onPause: () => (stats.pauses += 1) });
  const lane = async (): Promise<void> => {
    while (next < count) {
      next += 1;
      for (;;) {
        const turn = await pace.enter(over.signal);
        if (turn === undefined) return;
        active += 1;
        stats.wasMostAtOnce = Math.max(stats.wasMostAtOnce, active);
        const isAccepted = server.accepts();
        await sleep(isAccepted ? SEGMENT_MS : 30);
        active -= 1;
        if (isAccepted) {
          server.end?.();
          pace.accept(turn);
          pace.leave(turn);
          left -= 1;
          break;
        }
        stats.refused += 1;
        const isWorthWaiting = pace.refuse(turn, { isCertain: true });
        pace.leave(turn);
        if (!isWorthWaiting) return over.abort();
      }
    }
  };
  const done = Promise.all(Array.from({ length: LANES }, lane)).then(() => {
    leave();
    stats.seconds = (Date.now() - startedAt) / 1_000;
    stats.isComplete = left === 0;
    return stats;
  });
  return { done, cancel: () => over.abort() };
}

/** Let time pass until `done` is settled, and no longer: after a break, what was learned is forgotten. */
async function finish<T>(done: Promise<T>): Promise<T> {
  let isDone = false;
  void done.then(() => (isDone = true));
  while (!isDone) await vi.advanceTimersByTimeAsync(1_000);
  return done;
}

const download = (pace: HostPace, server: Server, count: number) => finish(start(pace, server, count).done);

describe("HostPace", () => {
  it("does not slow down a server without a limit", async () => {
    const { seconds, refused, wasMostAtOnce } = await download(new HostPace(), { accepts: () => true }, 400);
    expect(refused).toBe(0);
    expect(wasMostAtOnce).toBe(LANES);
    expect(seconds).toBeCloseTo(400 / FULL_SPEED, 0);
  });

  it("finishes at full speed when the rest fits into what the server accepted before", async () => {
    // 250 requests in 19 s, a pause until the 30 s are over, and the other 110 in 8 s.
    const { seconds, isComplete } = await download(new HostPace(), quota(250, 30), 360);
    expect(isComplete).toBe(true);
    expect(seconds).toBeLessThan(30 + 4 + 9);
  });

  it("is locked out once and not again", async () => {
    // More than 100 requests in 10 s are too fast here, which full speed is and half of it is not.
    const learned: string[] = [];
    const pace = new HostPace({ onLearned: (summary) => learned.push(summary) });
    const { seconds, isComplete } = await download(pace, lockout(100, 10, 60), 700);
    expect(isComplete).toBe(true);
    expect(learned).toHaveLength(1);
    expect(learned[0]).toMatch(/^refused requests for 6\d s after accepting 100 in 8 s; \d+ to go, continuing with up to 6\.\d a second$/u);
    // Out for a minute, noticed at most a sixth later; then half the speed for the other 600.
    expect(seconds).toBeLessThan(8 + 70 + (2 * 600) / FULL_SPEED + 2);
  });

  it("comes to accept as many requests as a server that counts them", async () => {
    // At best 100 a minute. Going on at full speed would mean eleven more pauses.
    const { seconds, pauses, isComplete } = await download(new HostPace(), quota(100, 60), 1_200);
    expect(isComplete).toBe(true);
    expect(seconds).toBeLessThan(12 * 60 * 1.25);
    expect(pauses).toBeLessThan(60);
  });

  it("finds the rate of a server that hands out permissions evenly", async () => {
    const { seconds, isComplete } = await download(new HostPace(), bucket(5, 50), 600);
    expect(isComplete).toBe(true);
    expect(seconds).toBeLessThan((550 / 5) * 1.1);
  });

  it.each([1, 2, 3])("keeps to %i requests at once where more are refused", async (count) => {
    const { seconds, refused, isComplete } = await download(new HostPace(), crowd(count), 300);
    expect(isComplete).toBe(true);
    expect(seconds).toBeLessThan((300 * SEGMENT_MS) / 1_000 / count + 8);
    expect(refused).toBeLessThan(15);
  });

  it("shares what it learned with the next download and with one at the same time", async () => {
    const pace = new HostPace();
    const server = lockout(100, 10, 60);
    await download(pace, server, 700);
    const next = await download(pace, server, 400);
    expect(next.refused).toBe(0);

    const both = [start(pace, server, 300), start(pace, server, 300)];
    const results = await finish(Promise.all(both.map(({ done }) => done)));
    expect(results.map(({ refused, isComplete }) => ({ refused, isComplete }))).toEqual([
      { refused: 0, isComplete: true },
      { refused: 0, isComplete: true },
    ]);
  });

  it("forgets it after a break of more than ten minutes", async () => {
    const pace = new HostPace();
    await download(pace, lockout(100, 10, 60), 700);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const { seconds } = await download(pace, { accepts: () => true }, 400);
    expect(seconds).toBeCloseTo(400 / FULL_SPEED, 0);
  });

  it("gets faster again when the limit was only temporary", async () => {
    // The first hundred go well, then the server is busy for a few seconds.
    let asked = 0;
    let busyUntil = 0;
    const server: Server = {
      accepts: () => {
        asked += 1;
        if (asked === 100) busyUntil = Date.now() + 3_000;
        return Date.now() >= busyUntil;
      },
    };
    const { seconds, isComplete } = await download(new HostPace(), server, 3_000);
    expect(isComplete).toBe(true);
    // 225 s at full speed; staying at half of it would take 440 s.
    expect(seconds).toBeLessThan(330);
  });

  it("waits as long as the server asks, and tells everybody who waits", async () => {
    const pace = new HostPace();
    const first = vi.fn();
    pace.join({ remaining: () => 10, onPause: first });
    const { signal } = new AbortController();
    const turn = await pace.enter(signal);
    expect(turn).toBeDefined();
    if (turn === undefined) return;
    expect(pace.refuse(turn, { retryAfterMs: 20_000, isCertain: true })).toBe(true);
    pace.leave(turn);
    expect(first).toHaveBeenCalledTimes(1);
    const later = vi.fn();
    pace.join({ remaining: () => 10, onPause: later });
    expect(later).toHaveBeenCalledTimes(1);

    let nextAt = 0;
    void pace.enter(signal).then(() => (nextAt = Date.now()));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(nextAt).toBe(1_000_000 + 20_000);
  });

  it("does not stop everything for a late refusal once the server accepts requests again", async () => {
    const pace = new HostPace();
    pace.join({ remaining: () => 100, onPause: () => undefined });
    const { signal } = new AbortController();
    const turn = async () => {
      const granted = await pace.enter(signal);
      if (granted === undefined) throw new Error("no turn");
      return granted;
    };
    const [first, slow] = [await turn(), await turn()];
    pace.refuse(first, { isCertain: true });
    pace.leave(first);
    const probing = turn();
    await vi.advanceTimersByTimeAsync(1_000);
    const probe = await probing;
    pace.accept(probe);
    pace.leave(probe);

    // This one was asked before the pause. What it is told now is out of date.
    expect(pace.refuse(slow, { retryAfterMs: 5 * 60_000, isCertain: true })).toBe(true);
    pace.leave(slow);
    const before = Date.now();
    const next = turn();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await next).startedAt - before).toBeLessThan(1_000);
  });

  it("tells a download that starts during a pause, also when the one that caused it is gone", async () => {
    const pace = new HostPace();
    const leave = pace.join({ remaining: () => 1, onPause: () => undefined });
    const turn = await pace.enter(new AbortController().signal);
    if (turn === undefined) throw new Error("no turn");
    pace.refuse(turn, { retryAfterMs: 60_000, isCertain: true });
    pace.leave(turn);
    leave();
    const onPause = vi.fn();
    pace.join({ remaining: () => 1, onPause });
    expect(onPause).toHaveBeenCalledTimes(1);
  });

  it("gives up after ten minutes without a single accepted request", async () => {
    const { isComplete, seconds, refused } = await download(new HostPace(), { accepts: () => false }, 10);
    expect(isComplete).toBe(false);
    expect(seconds).toBeGreaterThan(600);
    expect(seconds).toBeLessThan(700);
    expect(refused).toBeLessThan(40);
  });

  it("does not hold a limit against a download that starts after another one was cancelled", async () => {
    const pace = new HostPace();
    const locked = start(pace, { accepts: () => false }, 50);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    locked.cancel();
    expect((await locked.done).isComplete).toBe(false);
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    // Thirteen minutes after the first refusal, the patience of this one has to begin anew.
    const { isComplete, seconds } = await download(pace, quota(40, 5), 50);
    expect(isComplete).toBe(true);
    expect(seconds).toBeLessThan(30);
  });

  it("learns nothing when the limit was used up before the download began", async () => {
    // The first request is refused already, and once that is over there is no limit to be seen.
    const opensAt = Date.now() + 30_000;
    const pace = new HostPace();
    const { seconds } = await download(pace, { accepts: () => Date.now() >= opensAt }, 400);
    expect(seconds).toBeLessThan(30 + 5 + 400 / FULL_SPEED + 1);
  });

  it("learns nothing from refusals that may concern a single request", async () => {
    const pace = new HostPace();
    pace.join({ remaining: () => 100, onPause: () => undefined });
    const { signal } = new AbortController();
    const once = async (isAccepted: boolean): Promise<void> => {
      const turn = await pace.enter(signal);
      if (turn === undefined) throw new Error("no turn");
      if (isAccepted) pace.accept(turn);
      else pace.refuse(turn, { isCertain: false });
      pace.leave(turn);
    };
    const run = (async () => {
      for (let n = 0; n < 20; n += 1) await once(true);
      for (let n = 0; n < 5; n += 1) {
        await once(false);
        await once(true);
      }
      const before = Date.now();
      for (let n = 0; n < 50; n += 1) await once(true);
      return Date.now() - before;
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await run).toBe(0);
  });
});
