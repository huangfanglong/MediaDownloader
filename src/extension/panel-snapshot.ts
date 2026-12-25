/**
 * Panel view model: a plain, JSON-safe projection of the service state.
 *
 * The original UI renders directly from storage state; the rebuild pushes an explicit snapshot so
 * the panel never depends on internal Map/URL/Headers shapes (and can be tested without a DOM).
 */
import {
  WAIT_REASONS,
  encryptedMediaMessage,
  type MediaItem,
  type PlaylistEntry,
  type TabMeta,
  type WaitReason,
} from "../core/types.js";
import { renderBasename } from "../naming/render.js";
import { autoContainer } from "../plan/build.js";
import { selectPlaylistEntry } from "../plan/strategies.js";
import { decode } from "../protocol/serde.js";
import type { PersistentSettings } from "../settings/local.js";

export interface PanelMediaRow {
  hash: string;
  type: string;
  label: string;
  extension?: string;
  duration?: string | number;
  size?: number;
  /** Poster thumbnail URL rendered by the panel. */
  thumbnail?: string;
  /** Quality dropdown entries (best first); empty/undefined for single-rendition media. */
  variants?: Array<{ index: number; label: string; container?: string }>;
  /** Entry the preferred-quality setting selects; the menu starts there. */
  preferred_variant?: number;
  /** Why Auto will use a container different from the selected quality's codec. */
  muxNote?: string;
  /** Said before the download: a live stream can only be saved as far as it is available. */
  liveNote?: string;
  /** Muted hover-preview source (direct video track; absent for manifests). */
  preview?: string;
  /** Visible reason when this detected media cannot be downloaded yet. */
  download_disabled_reason?: string;
  /** Default download source tag (FMT for direct formats, HLS for m3u8). */
  source?: "FMT" | "HLS" | "DASH";
  /** Selectable sources; more than one only when the player exposed both FMT and HLS. */
  sources?: Array<{ value: "fmt" | "hls" | "dash"; label: "FMT" | "HLS" | "DASH" }>;
  has_drm: boolean;
}

export interface PanelDownloadRow {
  download_id: string;
  status: string;
  /** Media row this transfer belongs to, when known. */
  media_hash?: string;
  /** Tab it was started for. The same media can be open, and listed, in several tabs. */
  tab_id?: number;
  percent?: number;
  fetched_bytes_count?: number;
  bitrate?: number;
  /** Why nothing arrives at the moment. */
  waiting?: WaitReason;
}

export interface PanelNotificationRow {
  type: string;
  message?: string;
}

/** The settings the panel offers, in the form its controls use. */
export interface PanelSettings {
  preferred_quality: number | null;
  preferred_av_muxer: "mp4" | "mkv";
  download_directory: string;
  max_concurrent_downloads: number;
  youtube_throttle: boolean;
  preferred_audio_strategy: "original" | "user_language";
  preferred_audio_languages: string[];
  show_desktop_notifications: boolean;
  show_desktop_notifications_private: boolean;
  use_context_menu: boolean;
  /** The naming rules file as the user wrote it. */
  naming_rules: string;
}

export interface PanelSnapshot {
  tab_id?: number;
  page_url?: string;
  page_title?: string;
  default_action?: string;
  media: PanelMediaRow[];
  downloading: PanelDownloadRow[];
  notifications: PanelNotificationRow[];
  settings?: PanelSettings;
}

export interface PanelSnapshotInput {
  tabId?: number;
  meta?: TabMeta;
  media: ReadonlyMap<string, MediaItem> | readonly MediaItem[];
  downloading: ReadonlyMap<
    string,
    {
      status: string;
      percent?: number;
      fetched_bytes_count?: number;
      bitrate: number;
      waiting?: WaitReason;
      media?: { hash?: string };
      meta?: { tab_id?: number };
    }
  >;
  notifications: ReadonlyMap<
    string,
    { type: string; message?: string; details?: string; has_drm?: boolean }
  >;
  settings?: PersistentSettings;
}

export function panelSettings(settings: PersistentSettings): PanelSettings {
  return {
    preferred_quality: settings.preferred_quality,
    preferred_av_muxer: settings.preferred_av_muxer,
    download_directory: settings.download_directory,
    max_concurrent_downloads: settings.max_concurrent_downloads,
    youtube_throttle: settings.youtube_throttle,
    preferred_audio_strategy: settings.preferred_audio_strategy,
    preferred_audio_languages: [...settings.preferred_audio_languages],
    show_desktop_notifications: settings.show_desktop_notifications,
    show_desktop_notifications_private: settings.show_desktop_notifications_private,
    use_context_menu: settings.use_context_menu,
    naming_rules: settings.smartnaming.source ?? "",
  };
}

const LIVE_NOTE = "Live stream: saves only the part available now";

const toArray = (media: PanelSnapshotInput["media"]): MediaItem[] =>
  Array.isArray(media) ? [...media] : [...(media as ReadonlyMap<string, MediaItem>).values()];

/** Best-effort human label: smart-naming-aware basename plus the output extension. */
export function mediaLabel(media: MediaItem, meta?: TabMeta): string {
  const extension = media.extension ?? media.demuxer ?? "";
  let basename = media.title ?? media.filename ?? "";
  if (meta) {
    try {
      basename = renderBasename(
        { title: media.title, filename: media.filename },
        { title: meta.title, url: meta.url?.href },
        meta.smartnaming_rule,
      ).basename;
    } catch {
      // Keep the simple title fallback when the rule cannot render.
    }
  }
  if (!basename) basename = `${media.type} ${media.hash.slice(-6)}`;
  return extension ? `${basename}.${extension}` : basename;
}

/** Human-readable format label for the panel meta line (never the internal media type). */
export function formatLabel(row: Pick<PanelMediaRow, "type" | "extension">): string | undefined {
  const extension = row.extension?.toUpperCase();
  if (extension !== undefined && extension.length > 0) return extension;
  if (row.type === "m3u8" || row.type === "m3u8_playlist") return "HLS";
  if (row.type === "mpd_playlist") return "DASH";
  return undefined;
}

const DEMUXER_LABELS: Record<string, string> = {
  mp4: "MP4",
  m4a: "M4A",
  webm: "WEBM",
  mkv: "MKV",
  ts: "TS",
};

/** Quality label: `MP4 · 1920x1080 · 4MB/s`. */
export interface QualityFallback {
  width?: number;
  height?: number;
  bitrate?: number;
}

/** Human bitrate label (`MB/s`/`KB/s`) used by quality labels and measured-page metadata. */
export function bitrateLabel(bitrate: number | undefined): string | undefined {
  if (bitrate === undefined || !Number.isFinite(bitrate) || bitrate <= 0) return undefined;
  const bytesPerSecond = bitrate / 8;
  return bytesPerSecond >= 1e6
    ? `${(bytesPerSecond / 1e6).toFixed(1)}MB/s`
    : `${Math.max(1, Math.round(bytesPerSecond / 1e3))}KB/s`;
}

/** Quality label: format, resolution, approximate bitrate. */
export function variantLabel(entry: PlaylistEntry, index: number, fallback?: QualityFallback): string {
  const format = DEMUXER_LABELS[entry.demuxer] ?? (entry.demuxer.length > 0 ? entry.demuxer.toUpperCase() : undefined);
  const parts: string[] = [];
  if (format !== undefined) parts.push(format);
  const size = entry.quality.size;
  const width = size?.width ?? fallback?.width;
  const height = size?.height ?? fallback?.height;
  if (width !== undefined && height !== undefined) {
    parts.push(`${width}x${height}`);
  } else if (height !== undefined) {
    parts.push(`${height}p`);
  }
  const rate = bitrateLabel(entry.quality.bitrate ?? fallback?.bitrate);
  if (rate !== undefined) parts.push(rate);
  if (parts.length === 0) parts.push(`Quality ${index + 1}`);
  return parts.join(" · ");
}
function previewUrl(item: MediaItem): string | undefined {
  if (item.preview_url !== undefined) return item.preview_url.href;
  if (item.type === "http_playlist") {
    const entry = item.playlist?.[0];
    const video = entry?.av?.video;
    if (video !== undefined && video !== false) return video.href;
    return item.url?.href;
  }
  return undefined;
}

/**
 * An item the way the panel names it: with the extension its file will get, not the one its source
 * has. A stream with separate audio was listed as "clip.m2ts" and then saved as "clip.mp4".
 */
function asSaved(item: MediaItem, settings: PersistentSettings | undefined): MediaItem {
  const entry = selectPlaylistEntry(item, settings?.preferred_quality ?? undefined)?.entry;
  const extension =
    entry === undefined ? undefined : autoContainer(item, entry, settings?.preferred_av_muxer ?? "mp4");
  return extension === undefined || extension === item.extension ? item : { ...item, extension };
}

export function buildPanelSnapshot(input: PanelSnapshotInput): PanelSnapshot {
  const pageThumbnail = input.meta?.thumbnail_url?.href;
  const preferredMuxer = input.settings?.preferred_av_muxer ?? "mp4";
  const media = toArray(input.media).map((item): PanelMediaRow => ({
    hash: item.hash,
    type: item.type,
    label: mediaLabel(asSaved(item, input.settings), input.meta),
    ...((): { extension?: string } => {
      const { extension } = asSaved(item, input.settings);
      return extension === undefined ? {} : { extension };
    })(),
    ...(item.is_live === true
      ? { duration: "Live", liveNote: LIVE_NOTE }
      : item.duration !== undefined
        ? { duration: item.duration }
        : {}),
    ...((): { preferred_variant?: number } => {
      const index = selectPlaylistEntry(item, input.settings?.preferred_quality ?? undefined)?.index;
      return index === undefined || index === 0 ? {} : { preferred_variant: index };
    })(),
    ...(item.playlist?.[0]?.size !== undefined ? { size: item.playlist[0].size } : {}),
    ...((item.thumbnail_url?.href ?? pageThumbnail) !== undefined
      ? { thumbnail: item.thumbnail_url?.href ?? pageThumbnail }
      : {}),
    ...((): { variants: PanelMediaRow["variants"]; muxNote?: string } => {
      const fallbackQuality: QualityFallback = {
        ...(item.rendered_width !== undefined ? { width: item.rendered_width } : {}),
        ...(item.rendered_height !== undefined ? { height: item.rendered_height } : {}),
        ...(item.estimated_bitrate !== undefined ? { bitrate: item.estimated_bitrate } : {}),
      };
      const entries = item.playlist !== undefined && item.playlist.length > 0 ? item.playlist : undefined;
      const isHls = item.type === "m3u8" || item.type === "m3u8_playlist";
      if (entries === undefined) {
        const format = item.extension?.toUpperCase() ??
          (isHls ? "HLS" : item.type === "mpd_playlist" ? "DASH" : "Source");
        const parts = [format];
        if (fallbackQuality.width !== undefined && fallbackQuality.height !== undefined) {
          parts.push(`${fallbackQuality.width}x${fallbackQuality.height}`);
        }
        const rate = bitrateLabel(fallbackQuality.bitrate);
        if (rate !== undefined) parts.push(rate);
        const container = isHls
          ? autoContainer(item, { demuxer: item.demuxer ?? "mp4", quality: {} }, preferredMuxer)
          : undefined;
        return {
          variants: [{
            index: 0,
            label: parts.join(" · "),
            ...(container !== undefined ? { container } : {}),
          }],
        };
      }
      // Show the real rendition label even when it is the only one. "Best available" hid the
      // codec/resolution that the adapter already knew.
      const labels = entries.map((entry, index) => variantLabel(entry, index, fallbackQuality));
      // Instagram WEBM video with AAC audio uses MKV because that pair cannot be copied into WEBM.
      const isMixed = entries.map(
        (entry) =>
          item.type === "http_playlist" &&
          item.is_youtube !== true &&
          entry.demuxer === "webm" &&
          entry.av?.audio !== undefined &&
          entry.av.audio !== false,
      );
      const outputContainers = entries.map((entry, index) =>
        isMixed[index] ? "mkv" : autoContainer(item, entry, preferredMuxer),
      );
      const renderedLabels = labels.map((label, index) => {
        if (outputContainers[index] === "m2ts") return label.replace(/^MP4/u, "M2TS");
        return isMixed[index] ? label.replace(/^WEBM/u, "WEBM video") : label;
      });
      const labelCounts = new Map<string, number>();
      for (const label of renderedLabels) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      return {
        variants: renderedLabels.map((label, index) => ({
          index,
          label: (labelCounts.get(label) ?? 0) > 1 ? `${label} (${index + 1})` : label,
          ...(outputContainers[index] !== undefined ? { container: outputContainers[index] } : {}),
        })),
        ...(isMixed.includes(true) ? { muxNote: "WEBM video + AAC audio → saves as MKV" } : {}),
      };
    })(),
    ...(previewUrl(item) !== undefined ? { preview: previewUrl(item) } : {}),
    ...(item.type === "mpd_playlist"
      ? { download_disabled_reason: "DASH downloads are not supported yet" }
      : item.has_drm === true
        ? { download_disabled_reason: "Protected media cannot be downloaded" }
        : item.encryption !== undefined
          ? { download_disabled_reason: encryptedMediaMessage(item.encryption) }
          : {}),
    ...((): { source: PanelMediaRow["source"]; sources: NonNullable<PanelMediaRow["sources"]> } => {
      if (item.hls_url !== undefined) {
        return {
          source: "FMT",
          sources: [
            { value: "fmt", label: "FMT" },
            { value: "hls", label: "HLS" },
          ],
        };
      }
      if (item.type === "m3u8" || item.type === "m3u8_playlist") {
        return { source: "HLS", sources: [{ value: "hls", label: "HLS" }] };
      }
      if (item.type === "mpd_playlist") {
        return { source: "DASH", sources: [{ value: "dash", label: "DASH" }] };
      }
      return { source: "FMT", sources: [{ value: "fmt", label: "FMT" }] };
    })(),
    has_drm: item.has_drm ?? false,
  }));
  return {
    ...(input.tabId !== undefined ? { tab_id: input.tabId } : {}),
    ...(input.meta?.url !== undefined ? { page_url: input.meta.url.href } : {}),
    ...(input.meta?.title !== undefined ? { page_title: input.meta.title } : {}),
    ...(input.meta?.default_action !== undefined ? { default_action: input.meta.default_action } : {}),
    media,
    ...(input.settings === undefined ? {} : { settings: panelSettings(input.settings) }),
    downloading: [...input.downloading.entries()].map(([downloadId, entry]) => ({
      download_id: downloadId,
      status: entry.status,
      ...(entry.media?.hash !== undefined ? { media_hash: entry.media.hash } : {}),
      ...(entry.meta?.tab_id !== undefined ? { tab_id: entry.meta.tab_id } : {}),
      ...(entry.percent !== undefined ? { percent: entry.percent } : {}),
      ...(entry.fetched_bytes_count !== undefined ? { fetched_bytes_count: entry.fetched_bytes_count } : {}),
      ...(entry.bitrate !== undefined ? { bitrate: entry.bitrate } : {}),
      ...(entry.waiting !== undefined ? { waiting: entry.waiting } : {}),
    })),
    notifications: [...input.notifications.values()].map((notification) => ({
      type:
        notification.type === "download_error" && notification.has_drm === true
          ? "download_with_drm_failed"
          : notification.type,
      ...(notification.message !== undefined
        ? { message: notification.message }
        : notification.details !== undefined
          ? { message: notification.details }
          : {}),
    })),
  };
}

/** Hover preview plays this many seconds from a later position before looping back. */
export const PREVIEW_WINDOW_SECONDS = 12;

/** Where the hover preview starts: ~35% in (at least 5 s, never inside the last 12 s). */
export function previewStartSeconds(duration: number | undefined): number {
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) return 0;
  // Short clips: play the whole clip (a seek past the end would just stall).
  if (duration <= PREVIEW_WINDOW_SECONDS + 5) return 0;
  const preferred = Math.max(duration * 0.35, 5);
  return Math.min(preferred, duration - PREVIEW_WINDOW_SECONDS - 1);
}

/**
 * Display-only row signature. Excludes volatile fields (signed preview URL, size refresh) so a
 * routine 2-second snapshot does not rebuild the row DOM and close an open native dropdown.
 */
export function panelMediaSignature(media: readonly PanelMediaRow[]): string {
  return media
    .map((row) =>
      [
        row.hash,
        row.type,
        row.label,
        row.extension ?? "",
        String(row.duration ?? ""),
        String(row.size ?? ""),
        row.thumbnail ?? "",
        row.has_drm ? "1" : "0",
        row.source ?? "",
        (row.sources ?? []).map((source) => source.value).join(","),
        (row.variants ?? []).map((variant) => `${variant.index}:${variant.label}:${variant.container ?? ""}`).join(","),
        row.muxNote ?? "",
        row.liveNote ?? "",
        String(row.preferred_variant ?? ""),
        row.download_disabled_reason ?? "",
      ].join("\u0001"),
    )
    .join("\u0002");
}

// ---------------------------------------------------------------------------
// Incoming snapshot validation
// ---------------------------------------------------------------------------

/** Caps so a malformed or hostile snapshot cannot force unbounded DOM work in the panel. */
const MAX_MEDIA_ROWS = 200;
const MAX_DOWNLOADS = 100;
const MAX_NOTIFICATIONS = 50;
const MAX_VARIANTS = 100;
const MAX_SOURCES = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const notUndefined = <Value>(value: Value | undefined): value is Value => value !== undefined;

type PanelVariant = NonNullable<PanelMediaRow["variants"]>[number];
type PanelSource = NonNullable<PanelMediaRow["sources"]>[number];

const SOURCE_VALUES: readonly string[] = ["fmt", "hls", "dash"];
const SOURCE_LABELS: readonly string[] = ["FMT", "HLS", "DASH"];

function parseVariant(value: unknown): PanelVariant | undefined {
  if (!isRecord(value)) return undefined;
  const index = asFiniteNumber(value.index);
  const label = asString(value.label);
  if (index === undefined || label === undefined) return undefined;
  const container = asString(value.container);
  return { index, label, ...(container !== undefined ? { container } : {}) };
}

function parseSource(value: unknown): PanelSource | undefined {
  if (!isRecord(value)) return undefined;
  const source = asString(value.value);
  const label = asString(value.label);
  if (source === undefined || !SOURCE_VALUES.includes(source)) return undefined;
  if (label === undefined || !SOURCE_LABELS.includes(label)) return undefined;
  return { value: source as PanelSource["value"], label: label as PanelSource["label"] };
}

function parseMediaRow(value: unknown): PanelMediaRow | undefined {
  if (!isRecord(value)) return undefined;
  const hash = asString(value.hash);
  const label = asString(value.label);
  if (hash === undefined || hash.length === 0 || label === undefined) return undefined;
  const type = asString(value.type) ?? "";
  const extension = asString(value.extension);
  const durationValue = value.duration;
  const duration = typeof durationValue === "string" ? durationValue : asFiniteNumber(durationValue);
  const size = asFiniteNumber(value.size);
  const thumbnail = asString(value.thumbnail);
  const preview = asString(value.preview);
  const muxNote = asString(value.muxNote);
  const liveNote = asString(value.liveNote);
  const preferredVariant = asFiniteNumber(value.preferred_variant);
  const downloadDisabled = asString(value.download_disabled_reason);
  const variants = Array.isArray(value.variants)
    ? value.variants.slice(0, MAX_VARIANTS).map(parseVariant).filter(notUndefined)
    : [];
  const sources = Array.isArray(value.sources)
    ? value.sources.slice(0, MAX_SOURCES).map(parseSource).filter(notUndefined)
    : [];
  const sourceTag = value.source;
  return {
    hash,
    type,
    label,
    has_drm: value.has_drm === true,
    ...(extension !== undefined ? { extension } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(thumbnail !== undefined ? { thumbnail } : {}),
    ...(variants.length > 0 ? { variants } : {}),
    ...(muxNote !== undefined ? { muxNote } : {}),
    ...(liveNote !== undefined ? { liveNote } : {}),
    ...(preferredVariant !== undefined ? { preferred_variant: preferredVariant } : {}),
    ...(preview !== undefined ? { preview } : {}),
    ...(downloadDisabled !== undefined ? { download_disabled_reason: downloadDisabled } : {}),
    ...(sourceTag === "FMT" || sourceTag === "HLS" || sourceTag === "DASH" ? { source: sourceTag } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

function parseDownloadRow(value: unknown): PanelDownloadRow | undefined {
  if (!isRecord(value)) return undefined;
  const downloadId = asString(value.download_id);
  const status = asString(value.status);
  if (downloadId === undefined || downloadId.length === 0 || status === undefined) return undefined;
  const percent = asFiniteNumber(value.percent);
  const fetched = asFiniteNumber(value.fetched_bytes_count);
  const bitrate = asFiniteNumber(value.bitrate);
  const mediaHash = asString(value.media_hash);
  const tabId = asFiniteNumber(value.tab_id);
  const waiting = WAIT_REASONS.find((reason) => reason === value.waiting);
  return {
    download_id: downloadId,
    status,
    ...(mediaHash !== undefined && mediaHash.length > 0 ? { media_hash: mediaHash } : {}),
    ...(tabId !== undefined ? { tab_id: tabId } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(fetched !== undefined ? { fetched_bytes_count: fetched } : {}),
    ...(bitrate !== undefined ? { bitrate } : {}),
    ...(waiting !== undefined ? { waiting } : {}),
  };
}

function parseNotificationRow(value: unknown): PanelNotificationRow | undefined {
  if (!isRecord(value)) return undefined;
  const type = asString(value.type);
  if (type === undefined || type.length === 0) return undefined;
  const message = asString(value.message);
  return { type, ...(message !== undefined ? { message } : {}) };
}

/** The settings view needs every field; a partial object is treated as "no settings". */
function parseSettings(value: unknown): PanelSettings | undefined {
  if (!isRecord(value)) return undefined;
  const quality = value.preferred_quality === null ? null : asFiniteNumber(value.preferred_quality);
  const folder = asString(value.download_directory);
  const parallel = asFiniteNumber(value.max_concurrent_downloads);
  const rules = asString(value.naming_rules);
  if (quality === undefined || folder === undefined || parallel === undefined || rules === undefined) {
    return undefined;
  }
  return {
    preferred_quality: quality,
    preferred_av_muxer: value.preferred_av_muxer === "mkv" ? "mkv" : "mp4",
    download_directory: folder,
    max_concurrent_downloads: parallel,
    youtube_throttle: value.youtube_throttle === true,
    preferred_audio_strategy:
      value.preferred_audio_strategy === "user_language" ? "user_language" : "original",
    preferred_audio_languages: Array.isArray(value.preferred_audio_languages)
      ? value.preferred_audio_languages.map(asString).filter(notUndefined)
      : [],
    show_desktop_notifications: value.show_desktop_notifications === true,
    show_desktop_notifications_private: value.show_desktop_notifications_private === true,
    use_context_menu: value.use_context_menu === true,
    naming_rules: rules,
  };
}

/**
 * Decode and validate the snapshot pushed on channel 6.
 *
 * The panel is the last consumer of data that crossed a context boundary: a shape change in a
 * different build must degrade into "this snapshot is unusable" instead of an exception inside the
 * message listener. Unknown fields are dropped, malformed rows are skipped, and the arrays are
 * capped so a bad message cannot force unbounded DOM work.
 */
export function decodePanelSnapshot(wire: unknown): PanelSnapshot | undefined {
  let decoded: unknown;
  try {
    decoded = decode(wire);
  } catch {
    return undefined;
  }
  if (!isRecord(decoded)) return undefined;
  const media = decoded.media;
  if (!Array.isArray(media)) return undefined;
  const tabId = asFiniteNumber(decoded.tab_id);
  const pageUrl = asString(decoded.page_url);
  const pageTitle = asString(decoded.page_title);
  const defaultAction = asString(decoded.default_action);
  const downloading = Array.isArray(decoded.downloading) ? decoded.downloading : [];
  const notifications = Array.isArray(decoded.notifications) ? decoded.notifications : [];
  const settings = parseSettings(decoded.settings);
  return {
    ...(settings !== undefined ? { settings } : {}),
    ...(tabId !== undefined && Number.isInteger(tabId) && tabId > 0 ? { tab_id: tabId } : {}),
    ...(pageUrl !== undefined ? { page_url: pageUrl } : {}),
    ...(pageTitle !== undefined ? { page_title: pageTitle } : {}),
    ...(defaultAction !== undefined ? { default_action: defaultAction } : {}),
    media: media.slice(0, MAX_MEDIA_ROWS).map(parseMediaRow).filter(notUndefined),
    downloading: downloading.slice(0, MAX_DOWNLOADS).map(parseDownloadRow).filter(notUndefined),
    notifications: notifications.slice(-MAX_NOTIFICATIONS).map(parseNotificationRow).filter(notUndefined),
  };
}
