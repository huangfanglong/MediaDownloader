import type { MediaItem } from "../core/types.js";

/** Direct video tracks seen per tab, used to give manifest rows a muted hover preview. */
export class TabPreviews {
  private readonly byTab = new Map<number, { byAsset: Map<string, string> }>();

  clear(tabId: number): void {
    this.byTab.delete(tabId);
  }

  /** A stable id shared by a manifest and its sibling direct track (Twitter amplify videos). */
  private assetKey(raw: string): string | undefined {
    try {
      const url = new URL(raw);
      const amplify = /\/amplify_video\/(\d+)\//u.exec(url.pathname);
      if (amplify?.[1] !== undefined) return `tw:${amplify[1]}`;
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Record direct video tracks so later manifest rows can preview them on hover. */
  remember(tabId: number, item: MediaItem): void {
    const candidates: string[] = [];
    if (item.preview_url !== undefined) candidates.push(item.preview_url.href);
    if (item.type === "http_playlist") {
      for (const entry of item.playlist ?? []) {
        const video = entry.av?.video;
        if (video !== undefined && video !== false) candidates.push(video.href);
      }
    }
    const direct = candidates.filter((raw) => {
      try {
        const path = new URL(raw).pathname;
        if (/\.(?:m3u8|mpd)(?:$|[?#])/iu.test(path)) return false;
        // Twitter splits muxed media into /vid/ and /aud/ tracks; never use audio as a preview.
        if (/\/(?:aud|audio|mp4a)\//iu.test(path)) return false;
        return /\/(?:vid|video|media)\//iu.test(path) || /\.(?:mp4|m4v|webm|mov)(?:$|[?#])/iu.test(path);
      } catch {
        return false;
      }
    });
    if (direct.length === 0) return;
    let state = this.byTab.get(tabId);
    if (state === undefined) {
      state = { byAsset: new Map() };
      this.byTab.set(tabId, state);
    }
    for (const raw of direct) {
      const asset = this.assetKey(raw);
      if (asset !== undefined && !state.byAsset.has(asset)) state.byAsset.set(asset, raw);
    }
  }

  /** Preview URL for an item that did not carry one from its adapter. */
  previewFor(tabId: number, item: MediaItem): string | undefined {
    const state = this.byTab.get(tabId);
    if (state === undefined) return undefined;
    const urls = [
      ...(item.master_url !== undefined ? [item.master_url.href] : []),
      ...(item.url !== undefined ? [item.url.href] : []),
      ...(item.playlist ?? []).flatMap((entry) => {
        const result: string[] = [];
        if (entry.av?.video !== undefined && entry.av.video !== false) result.push(entry.av.video.href);
        if (entry.av?.audio !== undefined && entry.av.audio !== false) result.push(entry.av.audio.href);
        return result;
      }),
    ];
    for (const raw of urls) {
      const asset = this.assetKey(raw);
      if (asset === undefined) continue;
      const preview = state.byAsset.get(asset);
      if (preview !== undefined) return preview;
    }
    // No tab-wide fallback: an unmatched row stays poster-only rather than showing another
    // video's preview. Non-Twitter sibling mapping happens in the page adapter, where the two
    // hints came from the same page snapshot.
    return undefined;
  }
}
