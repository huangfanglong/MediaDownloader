/**
 * A page names the address in its player, the network reports where that address led to. Both used
 * to become a row, and the page's one failed because downloads do not follow redirects blindly.
 */
import { describe, expect, it } from "vitest";
import { itemFromHint } from "../src/extension/content-script.js";
import type { MediaItem } from "../src/core/types.js";
import type { DiscoveryEngine } from "../src/discovery/engine.js";
import { headerList, makeResponseStartedEvent, makeSendHeadersEvent } from "./fixtures/detection.js";
import { makeEngine } from "./helpers/discovery-harness.js";

const PAGE = "https://site.test/watch";
const ASKED = "https://site.test/play.mp4?id=7";
const SERVED = "https://cdn.example.com/files/7.mp4";

const hint = (extra: Record<string, unknown> = {}): MediaItem =>
  itemFromHint({ url: ASKED, kind: "file", source: "media-element", title: "My video", ...extra } as never, PAGE) as MediaItem;

function loadFile(engine: DiscoveryEngine): MediaItem | null {
  for (const url of [ASKED, SERVED]) engine.onSendHeaders(makeSendHeadersEvent({ requestId: "r1", url }));
  return engine.onResponseStarted(
    makeResponseStartedEvent({
      requestId: "r1",
      url: SERVED,
      type: "media",
      responseHeaders: headerList({ "content-type": "video/mp4", "content-length": "5000000" }),
    }),
  );
}

const rows = (engine: DiscoveryEngine): MediaItem[] => [...engine.mediaForTab(1).values()];

describe("redirected media", () => {
  it("is one row when the page reported it first", () => {
    const engine = makeEngine();
    engine.insertExternal(hint(), 1);
    loadFile(engine);
    expect(rows(engine)).toHaveLength(1);
    expect(rows(engine)[0]).toMatchObject({ title: "My video", extension: "mp4" });
    expect(rows(engine)[0]?.playlist?.[0]).toMatchObject({ size: 5_000_000, av: { video: new URL(SERVED) } });
  });

  it("is one row when the network saw it first", () => {
    const engine = makeEngine();
    const item = loadFile(engine);
    expect(engine.absorbRedirectedHint(hint(), 1)).toBe(item);
    expect(item?.title).toBe("My video");
    expect(engine.absorbRedirectedHint(hint({ url: "https://site.test/other.mp4" }), 1)).toBeUndefined();
  });

  it("keeps the page's row when that one offers several qualities", () => {
    const engine = makeEngine();
    const several = hint({
      variants: [
        { url: "https://site.test/play.mp4?id=7&q=1080", height: 1080, demuxer: "mp4" },
        { url: ASKED, height: 720, demuxer: "mp4" },
      ],
    });
    engine.insertExternal(several, 1);
    loadFile(engine);
    expect(rows(engine)).toHaveLength(1);
    expect(rows(engine)[0]?.playlist).toHaveLength(2);
    expect(engine.absorbRedirectedHint(several, 1)).toBeUndefined();
  });
});
