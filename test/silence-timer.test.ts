import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SilenceTimer } from "../src/extension/silence-timer.js";

const HALF_AN_HOUR = 30 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SilenceTimer", () => {
  it("calls back once, after the whole time without a sign of life", () => {
    const onSilence = vi.fn();
    const timer = new SilenceTimer(HALF_AN_HOUR, onSilence);
    vi.advanceTimersByTime(HALF_AN_HOUR - 1);
    timer.touch();
    vi.advanceTimersByTime(HALF_AN_HOUR - 1);
    expect(onSilence).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onSilence).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HALF_AN_HOUR);
    expect(onSilence).toHaveBeenCalledTimes(1);
  });

  it("is not over when a computer wakes up, and only the wait that was running is due", () => {
    const onSilence = vi.fn();
    new SilenceTimer(HALF_AN_HOUR, onSilence);
    vi.advanceTimersToNextTimer();
    expect(onSilence).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("can be stopped", () => {
    const onSilence = vi.fn();
    new SilenceTimer(HALF_AN_HOUR, onSilence).stop();
    vi.advanceTimersByTime(HALF_AN_HOUR * 2);
    expect(onSilence).not.toHaveBeenCalled();
  });
});
