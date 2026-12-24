/**
 * Requests that a server leaves hanging took one lane of a download after the other, until it stood
 * still for as long as the server kept them open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok, type Result } from "../src/core/option.js";
import { abortedError, type RetryError } from "../src/transfer/retry.js";
import { StallWatch, type WatchedRequest } from "../src/transfer/stall-watch.js";

const KB = 1_000;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A request whose body of `bytes` arrives evenly over `ms`; Infinity never brings any. */
const taking = (ms: number, bytes = 100 * KB) => ({ signal, onBytes }: WatchedRequest) =>
  new Promise<Result<number, RetryError>>((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const share = Math.min(1, (Date.now() - started) / ms);
      onBytes(Math.floor(bytes * share));
      if (share === 1) finish(ok(bytes));
    }, 100);
    const finish = (result: Result<number, RetryError>): void => {
      clearInterval(timer);
      resolve(result);
    };
    signal.addEventListener("abort", () => finish(err(abortedError())));
  });

/** What became of a request, and when. */
async function outcome(running: Promise<Result<unknown, RetryError>>): Promise<string> {
  const result = await running;
  const seconds = Math.round(Date.now() / 100) / 10;
  if (result.tag === "Ok") return `done at ${seconds} s`;
  return `${result.error.kind} (${result.error.scope}) at ${seconds} s`;
}

/** Keep `lanes` lanes busy with requests that take `ms` each. */
function busy(watch: StallWatch, lanes: number, ms: number): () => void {
  let isOver = false;
  for (let lane = 0; lane < lanes; lane += 1) {
    void (async () => {
      while (!isOver) await watch.run(0, taking(ms));
    })();
  }
  return () => {
    isOver = true;
  };
}

describe("StallWatch", () => {
  it.each([
    ["is never answered", Infinity],
    ["arrives at a trickle", 600_000],
  ])("gives up a request that %s while the others are quick", async (_name, ms) => {
    const watch = new StallWatch();
    const stop = busy(watch, 3, 300);
    const hanging = outcome(watch.run(0, taking(ms)));
    await vi.advanceTimersByTimeAsync(10_000);
    stop();
    expect(await hanging).toBe("stalled (request) at 5 s");
  });

  it("waits twice as long every time the same request hangs, up to a minute", async () => {
    const watch = new StallWatch();
    const stop = busy(watch, 3, 300);
    const times: number[] = [];
    const lane = (async () => {
      for (let tries = 0; tries < 6; tries += 1) {
        const started = Date.now();
        await watch.run(tries, taking(Infinity));
        times.push((Date.now() - started) / 1000);
      }
    })();
    await vi.advanceTimersByTimeAsync(300_000);
    stop();
    await lane;
    expect(times).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it("measures patience by what is usual, not by the clock", async () => {
    const watch = new StallWatch();
    const stop = busy(watch, 3, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const slow = outcome(watch.run(0, taking(35_000, 10 * KB)));
    const hanging = outcome(watch.run(0, taking(Infinity)));
    await vi.advanceTimersByTimeAsync(60_000);
    stop();
    expect(await slow).toBe("done at 45 s");
    expect(await hanging).toBe("stalled (request) at 50 s");
  });

  it("leaves responses alone that the server sends one after the other", async () => {
    // HTTP/2 servers may do that: three of four requests get nothing until it is their turn.
    const watch = new StallWatch();
    let line = Promise.resolve();
    const queued = ({ signal, onBytes }: WatchedRequest): Promise<Result<number, RetryError>> => {
      const turn = line.then(() => (signal.aborted ? err(abortedError()) : taking(8_000)({ signal, onBytes, keep: () => undefined })));
      line = turn.then(() => undefined);
      return turn;
    };
    const results: string[] = [];
    const lanes = Array.from({ length: 4 }, async () => {
      for (let n = 0; n < 5; n += 1) results.push((await watch.run(0, queued)).tag);
    });
    await vi.advanceTimersByTimeAsync(200_000);
    await Promise.all(lanes);
    expect(results).toEqual(Array.from({ length: 20 }, () => "Ok"));
  });

  it("only tries the newest request again when everything has slowed down", async () => {
    const watch = new StallWatch();
    const stop = busy(watch, 4, 300);
    await vi.advanceTimersByTimeAsync(3_000);
    stop();
    await vi.advanceTimersByTimeAsync(1_000);
    const slow = [1, 2, 3, 4].map(() => outcome(watch.run(0, taking(20_000))));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await Promise.all(slow)).toEqual([
      "done at 24 s",
      "done at 24 s",
      "done at 24 s",
      "stalled (slowness) at 9 s",
    ]);
  });

  it("reports silence once, and goes on when the server does", async () => {
    const onSilence = vi.fn();
    const watch = new StallWatch({ onSilence });
    const stop = busy(watch, 4, 300);
    await vi.advanceTimersByTimeAsync(3_000);
    stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSilence).not.toHaveBeenCalled();

    const waiting = [1, 2, 3].map(() => outcome(watch.run(0, taking(Infinity))));
    const renewed: string[] = [];
    let tries = 0;
    const isBack = (): boolean => Date.now() >= 100_000;
    const lane = (async () => {
      while (!isBack()) {
        renewed.push(await outcome(watch.run(tries, taking(Infinity))));
        tries += 1;
      }
      renewed.push(await outcome(watch.run(tries, taking(300))));
      for (let n = 0; n < 10; n += 1) await watch.run(0, taking(300));
    })();
    await vi.advanceTimersByTimeAsync(130_000);
    await lane;
    // The others keep waiting, in case the server is only slow. One request finds out when it is back.
    expect(renewed).toEqual([
      "stalled (silence) at 9 s",
      "stalled (silence) at 19 s",
      "stalled (silence) at 39 s",
      "stalled (silence) at 59 s",
      "stalled (silence) at 79 s",
      "stalled (silence) at 99 s",
      "stalled (silence) at 119 s",
      "done at 119.3 s",
    ]);
    expect(await Promise.all(waiting)).toEqual(["stalled (request) at 120 s", "stalled (request) at 120 s", "stalled (request) at 120 s"]);
    expect(onSilence).toHaveBeenCalledTimes(1);
  });

  it("counts the silence from the last byte, also while a request is repeated", async () => {
    const silences: number[] = [];
    const watch = new StallWatch({ onSilence: () => silences.push(Date.now()) });
    const quick = watch.run(0, taking(300));
    const hanging = (async () => {
      for (let tries = 0; tries < 2; tries += 1) await watch.run(tries, taking(Infinity));
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([quick, hanging]);
    expect(silences).toEqual([6_000]);
  });

  it("gives a server time that nothing is known about yet", async () => {
    const watch = new StallWatch();
    const first = [1, 2].map(() => outcome(watch.run(0, taking(Infinity))));
    await vi.advanceTimersByTimeAsync(31_000);
    const again = outcome(watch.run(1, taking(Infinity)));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await first[1]).toBe("stalled (silence) at 30 s");
    expect(await again).toBe("stalled (silence) at 91 s");
  });

  it("never gives up a request that nothing could replace", async () => {
    const watch = new StallWatch();
    const stop = busy(watch, 3, 300);
    const kept = outcome(
      watch.run(0, (watched) => {
        watched.keep();
        return taking(90_000)(watched);
      }),
    );
    await vi.advanceTimersByTimeAsync(100_000);
    stop();
    expect(await kept).toBe("done at 90 s");
  });

  it("measures a long body piece by piece", async () => {
    const watch = new StallWatch({ pieceBytes: 100 * KB });
    // Ten minutes at 1 MB/s are fine for a single request; five seconds without a byte are not.
    const long = outcome(watch.run(0, taking(600_000, 600_000 * KB)));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await long).toBe("done at 600 s");

    const stopping = outcome(
      watch.run(0, ({ signal, onBytes }) => {
        const timer = setInterval(() => onBytes(Math.min(Date.now() - 600_000, 20_000) * KB), 100);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            clearInterval(timer);
            resolve(err(abortedError()));
          });
        });
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await stopping).toMatch(/^stalled \(\w+\) at 625 s$/u);
  });

  it("passes other errors on, and one that the request throws when it is given up", async () => {
    const watch = new StallWatch();
    await expect(watch.run(0, () => Promise.reject(new Error("broken")))).rejects.toThrow("broken");
    const thrown = outcome(
      watch.run(0, ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await thrown).toBe("stalled (silence) at 30 s");
  });
});
