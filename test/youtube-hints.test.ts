/**
 * How often a visible YouTube page is asked for its formats, and which audio track is offered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hintsFromYouTubePlayerResponse } from "../src/extension/page-youtube.js";

const HOUR = 60 * 60_000;
const START = Date.UTC(2026, 0, 1);
/** The page hook looks for media at this interval for as long as the tab is visible. */
const POLL_MS = 4_000;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  vi.resetModules();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const answer = (expiresAt: number): unknown => {
  const track = (itag: number, mimeType: string): unknown => ({
    itag,
    mimeType,
    url: `https://r1.googlevideo.com/videoplayback?itag=${itag}&expire=${Math.floor(expiresAt / 1000)}`,
  });
  return {
    playabilityStatus: { status: "OK" },
    streamingData: { adaptiveFormats: [track(137, 'video/mp4; codecs="avc1"'), track(140, "audio/mp4")] },
  };
};

async function pollFor(hours: number, body: () => unknown): Promise<number> {
  const { cachedYouTubeHints } = await import("../src/extension/page-youtube.js");
  const request = vi.fn(async () => new Response(JSON.stringify(body()), { status: 200 }));
  for (let elapsed = 0; elapsed < hours * HOUR; elapsed += POLL_MS) {
    await cachedYouTubeHints("https://www.youtube.com/watch?v=abcdefghijk", request as never);
    vi.setSystemTime(Date.now() + POLL_MS);
  }
  return request.mock.calls.length;
}

describe("asking YouTube's player API", () => {
  it("happens again only shortly before the addresses expire", async () => {
    expect(await pollFor(7, () => answer(Date.now() + 6 * HOUR))).toBe(2);
  });

  it("slows down while a video has no usable formats", async () => {
    // Five clients per attempt: 5 s, 10 s, 20 s ... up to one attempt every ten minutes.
    const requests = await pollFor(1, () => ({ playabilityStatus: { status: "OK" } }));
    expect(requests / 5).toBeLessThanOrEqual(12);
    expect(requests).toBeGreaterThan(0);
  });

  it("sends one request when several polls ask at the same moment", async () => {
    const { cachedYouTubeHints } = await import("../src/extension/page-youtube.js");
    const request = vi.fn(async () => new Response(JSON.stringify(answer(Date.now() + HOUR)), { status: 200 }));
    const url = "https://www.youtube.com/watch?v=abcdefghijk";
    const [first, second] = await Promise.all([
      cachedYouTubeHints(url, request as never),
      cachedYouTubeHints(url, request as never),
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
  });
});

describe("audio of a dubbed video", () => {
  it("is the original, not the track with the highest bitrate", () => {
    const audio = (name: string, bitrate: number, extra: Record<string, unknown>): never =>
      ({ mimeType: "audio/mp4", bitrate, url: `https://r1.googlevideo.com/${name}`, ...extra }) as never;
    const [hint] = hintsFromYouTubePlayerResponse({
      streamingData: {
        adaptiveFormats: [
          { mimeType: 'video/mp4; codecs="avc1"', height: 1080, url: "https://r1.googlevideo.com/video" },
          audio("dub", 200_000, { audioTrack: { audioIsDefault: false } }),
          audio("levelled", 150_000, { audioTrack: { audioIsDefault: true }, isDrc: true }),
          audio("original", 130_000, { audioTrack: { audioIsDefault: true } }),
        ],
      },
    });
    expect(hint?.audio_url).toBe("https://r1.googlevideo.com/original");
  });
});
