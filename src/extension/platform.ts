/**
 * Runtime platform facts the loop cares about.
 *
 * Evidence: the original branches on a browser flag (`Ue`) derived from
 * `navigator.userAgent`/`browser` presence (only the user agent is used here, see
 * {@link detectPlatform}), and on a Firefox flag (`qe`) for a few behaviours;
 * Chromium additionally gets `extraHeaders` on webRequest listeners and `offscreen` documents.
 * Reproduced as data so the rest of the code can stay platform-agnostic and testable.
 */

export type Platform = "chromium" | "firefox";

export interface PlatformProfile {
  readonly platform: Platform;
  /** Chromium requires `extraHeaders` in extraInfoSpec to see Cookie/Set-Cookie. */
  readonly needsExtraHeaders: boolean;
  /** Offscreen documents exist on Chromium (Firefox uses a different background model). */
  readonly supportsOffscreenDocuments: boolean;
  /** Side panel API support. */
  readonly supportsSidePanel: boolean;
}

export function detectPlatform(hints: { userAgent: string; hasSidePanel: boolean }): PlatformProfile {
  // The user agent is the only reliable signal: Chrome 148 added a global `browser` object, so the
  // old "has a browser namespace" test classified every current Chromium as Firefox and dropped
  // `extraHeaders`, which hid Referer from the header replay.
  const platform: Platform = /firefox|fxios/i.test(hints.userAgent) ? "firefox" : "chromium";
  return {
    platform,
    needsExtraHeaders: platform === "chromium",
    supportsOffscreenDocuments: platform === "chromium",
    supportsSidePanel: hints.hasSidePanel,
  };
}
