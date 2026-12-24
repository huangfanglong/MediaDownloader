import { describe, expect, it } from "vitest";
import { detectPlatform } from "../src/extension/platform.js";

const EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";

describe("platform detection", () => {
  it("still knows Chromium now that it has a global `browser` object, too", () => {
    (globalThis as { browser?: unknown }).browser = {};
    try {
      // Without `extraHeaders` the browser hides Referer and Origin from the header capture.
      expect(detectPlatform({ userAgent: EDGE, hasSidePanel: true })).toMatchObject({
        platform: "chromium",
        needsExtraHeaders: true,
      });
    } finally {
      delete (globalThis as { browser?: unknown }).browser;
    }
    expect(
      detectPlatform({ userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:151.0) Gecko/20100101 Firefox/151.0", hasSidePanel: false }),
    ).toMatchObject({ platform: "firefox", needsExtraHeaders: false });
  });
});
