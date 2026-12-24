/**
 * Panel-scoped UI state that lives as long as the panel page does.
 *
 * The panel survives tab switches and SPA navigations, so anything it remembers per media item
 * must be bounded; a plain growing map would keep every hash the user ever touched for the whole
 * browser session.
 */
import { BoundedCache } from "./bounded-cache.js";

/** What the user chose for one media row; a control that was never touched has no entry. */
export interface MediaSelection {
  quality?: string;
  format?: string;
  source?: string;
}

/** How many per-media selections are remembered before the least recently used one is dropped. */
export const MEDIA_SELECTION_CAP = 200;

/** Per-media quality/format/source choices, kept across row rebuilds and tab switches. */
export class MediaSelections {
  private readonly entries = new BoundedCache<string, MediaSelection>(
    MEDIA_SELECTION_CAP,
    Number.POSITIVE_INFINITY,
  );

  get(hash: string): MediaSelection | undefined {
    return this.entries.get(hash);
  }

  /**
   * Merge one changed control into the media's stored choice. The others stay open: filling them in
   * here once turned "MKV, please" into "MKV in the first quality", against the preferred one.
   */
  save(hash: string, patch: MediaSelection): void {
    this.entries.set(hash, { ...this.entries.get(hash), ...patch });
  }

  get size(): number {
    return this.entries.size;
  }
}
