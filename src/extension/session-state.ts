/**
 * In-memory session state of the service worker and the copy of it that reaches `storage.session`.
 *
 * Everything here is data plus pure functions over it; the worker owns when state changes.
 */
import type { DownloadPlan, DownloadProgress, MediaItem, TabMeta, WaitReason } from "../core/types.js";
import { clampPercent } from "../core/progress.js";
import { isCredentialHeader } from "../transfer/fetch.js";
import { composeFilename } from "../transfer/save.js";

export interface DownloadingEntry {
  bitrate: number;
  status: "queuing" | "downloading" | "finalizing";
  download_args: DownloadPlan;
  media: MediaItem;
  meta: TabMeta;
  percent?: number;
  fetched_bytes_count?: number;
  output_duration_s?: number;
  /** Timestamp of the last byte sample; used only for interval download speed. */
  progress_sample_at?: number;
  /** Why nothing arrives at the moment. */
  waiting?: WaitReason;
}

export function applyDownloadProgress(entry: DownloadingEntry, progress: DownloadProgress, now: number): void {
  entry.waiting = progress.waiting;
  if (progress.status === "finalizing") {
    entry.status = "finalizing";
    return;
  }
  if (progress.status !== "downloading") return;
  entry.status = "downloading";
  if (progress.percent !== undefined && progress.percent.is_known) {
    // Receiving boundary: the wire unit is 0..100 (core/progress.ts), so never persist a wild value.
    const percent = clampPercent(progress.percent.value);
    if (percent !== undefined) entry.percent = percent;
  }
  if (progress.output_duration_s !== undefined) entry.output_duration_s = progress.output_duration_s;
  const fetched = progress.fetched_bytes_count;
  if (fetched === undefined || !Number.isFinite(fetched) || fetched < 0) return;
  const previousBytes = entry.fetched_bytes_count;
  const previousAt = entry.progress_sample_at;
  if (previousBytes !== undefined && fetched < previousBytes) entry.bitrate = 0;
  if (
    previousBytes !== undefined &&
    previousAt !== undefined &&
    fetched >= previousBytes &&
    now > previousAt
  ) {
    entry.bitrate = (fetched - previousBytes) * 8 * 1000 / (now - previousAt);
  }
  entry.fetched_bytes_count = fetched;
  entry.progress_sample_at = now;
}

/** Notices about a file that was saved, whether or not it is the whole media. */
export const SAVED_NOTICES: ReadonlySet<NotificationRecord["type"]> = new Set([
  "download_success",
  "download_incomplete",
  "download_live_part",
]);

export interface NotificationRecord {
  type:
    | "tos"
    | "download_error"
    | "download_interrupted"
    | "download_success"
    /** Saved, but some parts of the media are missing. */
    | "download_incomplete"
    /** Saved the part of a live stream that was available. */
    | "download_live_part"
    | "limit_youtube"
    | "no_youtube"
    | "youtube_403";
  timestamp?: number;
  details?: string;
  message?: string;
  url?: URL;
  favicon?: URL;
  media_type?: string;
  has_drm?: boolean;
  /** Panel page that has shown this record; unseen records are what the toolbar badge counts. */
  seen_by?: string;
}

export interface DownloadedRecord {
  downloaded_id: string;
  path: string;
  browser_download_id: number;
  media_hash: string;
  download_timestamp: number;
  origin_url: string | null;
  origin_favicon_url: string | null;
  has_drm: boolean;
  subdir?: string;
}

export interface TabDiscovered {
  meta?: TabMeta;
  media: Map<string, MediaItem>;
}

export interface SessionState {
  current_win_tab: { tab_id?: number; win_id?: number };
  discovered: Map<number, TabDiscovered>;
  downloading: Map<string, DownloadingEntry>;
  notifications: Map<string, NotificationRecord>;
  transient_history: DownloadedRecord[];
}

export const createSessionState = (): SessionState => ({
  current_win_tab: {},
  discovered: new Map(),
  downloading: new Map(),
  notifications: new Map(),
  transient_history: [],
});

/** Drop every credential-bearing header before a session copy is written to storage. */
function redactHeaders(headers: Headers): Headers {
  const redacted = new Headers();
  for (const [name, value] of headers) {
    if (!isCredentialHeader(name)) redacted.set(name, value);
  }
  return redacted;
}

/** Cookies are not missed: requests carry the browser's own ones. */
const needsCredentials = (headers: Headers): boolean =>
  [...headers.keys()].some((name) => isCredentialHeader(name) && !/cookie/u.test(name));

const redactMedia = (media: MediaItem): MediaItem => ({
  ...media,
  sent_headers: redactHeaders(media.sent_headers),
  ...(needsCredentials(media.sent_headers) ? { lacks_credentials: true } : {}),
});

export interface ReconciledSession {
  session: SessionState;
  /** Downloads that belonged to the previous worker lifetime and cannot be resumed. */
  interrupted: DownloadingEntry[];
}

/**
 * A stored session was written by a service-worker lifetime that no longer exists. Its
 * `downloading` rows describe work this worker cannot own: the queue task and the worker
 * correlation that drove them died with that lifetime. Detach them so they are reported as
 * interrupted instead of being shown as active transfers.
 */
export function reconcileRestoredSession(session: SessionState): ReconciledSession {
  if (session.downloading.size === 0) return { session, interrupted: [] };
  return {
    session: { ...session, downloading: new Map<string, DownloadingEntry>() },
    interrupted: [...session.downloading.values()],
  };
}

/** Best-effort filename for an interruption notice; stored entries may predate the current schema. */
export function interruptedDownloadName(entry: DownloadingEntry): string {
  try {
    return composeFilename(entry.download_args);
  } catch {
    return "Download";
  }
}

/** Session copy safe to persist (credential-bearing headers stripped from plans and media items). */
export function redactSessionForStorage(session: SessionState): SessionState {
  const downloading = new Map<string, DownloadingEntry>();
  for (const [id, entry] of session.downloading) {
    downloading.set(id, {
      ...entry,
      download_args: { ...entry.download_args, headers: redactHeaders(entry.download_args.headers) },
      media: redactMedia(entry.media),
    });
  }
  const discovered = new Map<number, TabDiscovered>();
  for (const [tabId, tab] of session.discovered) {
    const media = new Map<string, MediaItem>();
    for (const [hash, item] of tab.media) media.set(hash, redactMedia(item));
    discovered.set(tabId, { ...tab, media });
  }
  return { ...session, downloading, discovered };
}
