/**
 * Names to re-assert for blob downloads we started (`chrome.downloads.onDeterminingFilename`).
 *
 * The hook reports the blob URL on some Chrome builds and omits it on others, so a pending name is
 * matched by download id first, then by blob URL, and only then by order. The order fallback must
 * be FIFO: Chrome raises one filename event per download in the order the downloads were started,
 * and the old "most recent name wins" pick handed both racing downloads the same (last) name.
 */
export const MAX_PENDING_DOWNLOAD_NAMES = 100;

export interface PendingDownloadItem {
  /** Download id, when Chrome provides it on the filename event. */
  id?: number;
  /** Blob URL, when Chrome provides it on the filename event. */
  url?: string;
  /** This extension started the download; false for the user's and other extensions' downloads. */
  byExtensionId?: boolean;
  /** Name Chrome proposed; only logged, never used. */
  filename: string;
}

export class PendingDownloadNames {
  private readonly entries: Array<{ id?: number; url?: string; filename: string }> = [];

  /** Register the name for a download about to be started from `url`. */
  addUrl(url: string, filename: string): void {
    this.remove((entry) => entry.url === url);
    this.entries.push({ url, filename });
    this.trim();
  }

  /**
   * Register the name against the download id returned by `chrome.downloads.download`. When the
   * filename event already consumed the URL entry there is nothing left to link; adding the name
   * again would leave a stale entry for some later download to pick up.
   */
  addId(id: number, filename: string, url?: string): void {
    const linked =
      (url !== undefined
        ? this.entries.find((entry) => entry.url === url && entry.id === undefined)
        : undefined) ??
      this.entries.find((entry) => entry.id === undefined && entry.filename === filename);
    if (linked !== undefined) {
      linked.id = id;
    } else if (url === undefined) {
      this.remove((entry) => entry.id === id);
      this.entries.push({ id, filename });
    }
    this.trim();
  }

  /** Forget a download that never started (the browser call failed). */
  discardUrl(url: string): void {
    this.remove((entry) => entry.url === url);
  }

  /**
   * Best name for one filename event, consuming the entry it matched. Returns `undefined` when the
   * event does not belong to a pending download we started.
   */
  resolve(item: PendingDownloadItem): string | undefined {
    if (item.id !== undefined) {
      const index = this.entries.findIndex((entry) => entry.id === item.id);
      if (index >= 0) return this.entries.splice(index, 1)[0]?.filename;
    }
    if (item.url !== undefined) {
      const index = this.entries.findIndex((entry) => entry.url === item.url);
      if (index >= 0) return this.entries.splice(index, 1)[0]?.filename;
      // The event names its URL and it is not one we registered: guessing by order here handed our
      // pending name to another extension's download.
      return undefined;
    }
    if (item.byExtensionId !== true) return undefined;
    // FIFO: the oldest still-pending name belongs to the earliest download, matching the order in
    // which Chrome raises these events.
    return this.entries.shift()?.filename;
  }

  get size(): number {
    return this.entries.length;
  }

  private remove(predicate: (entry: { id?: number; url?: string; filename: string }) => boolean): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      if (predicate(this.entries[index]!)) this.entries.splice(index, 1);
    }
  }

  private trim(): void {
    while (this.entries.length > MAX_PENDING_DOWNLOAD_NAMES) {
      this.entries.shift();
    }
  }
}
