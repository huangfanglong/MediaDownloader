/**
 * Presentation model for the panel's bottom status bar.
 *
 * The service exposes raw machine states (`queuing`, `downloading`, `finalizing`) and raw
 * notification types (`download_error`, ...). The panel must never concatenate those tokens into
 * user-visible copy ("Downloading downloading"); this module maps them to a small, consistent
 * status model with a tone and an optional progress value.
 */
import type { PanelDownloadRow, PanelNotificationRow } from "./panel-snapshot.js";

export type StatusTone = "idle" | "progress" | "success" | "warning" | "error";

export interface StatusPresentation {
  tone: StatusTone;
  label: string;
  detail?: string;
  /** 0..100 for a determinate progress bar; absent when the total size is unknown. */
  percent?: number;
}

const DOWNLOAD_LABELS: Record<string, { label: string; detail: string }> = {
  queuing: { label: "Preparing download", detail: "Waiting to start…" },
  downloading: { label: "Downloading", detail: "Transferring data…" },
  finalizing: { label: "Finishing file", detail: "Processing the downloaded media…" },
};

/** Shown in place of the speed while nothing arrives; short enough for a narrow side panel. */
const WAITING_NOTES: Record<NonNullable<PanelDownloadRow["waiting"]>, string> = {
  rate_limit: "paused by server limit",
  no_answer: "waiting for server",
  no_connection: "waiting for connection",
};

const NOTIFICATION_LABELS: Record<string, string> = {
  download_complete: "Download complete",
  download_success: "Download complete",
  download_incomplete: "Saved, but parts are missing",
  download_live_part: "Saved part of a live stream",
  download_error: "Download failed",
  download_interrupted: "Download interrupted",
  download_with_drm_failed: "Protected media cannot be downloaded",
  youtube_too_many_downloads: "YouTube is limiting downloads",
  limit_youtube: "YouTube download limit",
  no_youtube: "YouTube downloads are unavailable in this browser",
  tos: "Please review the terms of service",
};

const capitalize = (value: string): string => `${value.charAt(0).toUpperCase()}${value.slice(1)}`;

const humanize = (value: string): string => {
  const words = value.replace(/[_-]+/gu, " ").trim();
  return words.length === 0 ? "Update" : capitalize(words);
};

const validPercent = (value: number | undefined): number | undefined => {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, Math.round(value)));
};

const formatBytes = (value: number | undefined): string | undefined => {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  const units = ["B", "KB", "MB", "GB", "TB"];
  let scaled = value;
  let unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[unit]}`;
};

const formatSpeed = (bitrate: number | undefined): string | undefined => {
  if (bitrate === undefined || !Number.isFinite(bitrate) || bitrate <= 0) return undefined;
  const bytesPerSecond = formatBytes(bitrate / 8);
  return bytesPerSecond === undefined ? undefined : `${bytesPerSecond}/s`;
};

const downloadPresentation = (downloads: readonly PanelDownloadRow[]): StatusPresentation => {
  const first = downloads[0];
  if (first === undefined) return { tone: "idle", label: "Ready" };

  // The percentage counts downloaded bytes. A file that is being merged or converted has stopped
  // counting, and showing its last value ("0% complete" for a fast download) looks like a hang.
  const progressEntry = downloads.find(
    (entry) => !["queuing", "finalizing"].includes(entry.status) && validPercent(entry.percent) !== undefined,
  );
  const percent = validPercent(progressEntry?.percent);
  const bytesEntry = downloads.find(
    (entry) => entry.status === "downloading" && formatBytes(entry.fetched_bytes_count) !== undefined,
  );
  const bytes = formatBytes(bytesEntry?.fetched_bytes_count);
  const running = downloads.find((entry) => entry.status === "downloading");
  const speed = formatSpeed(running?.bitrate);
  const known = DOWNLOAD_LABELS[first.status];
  const label = downloads.length > 1 ? `Downloading ${downloads.length} items` : known?.label ?? humanize(first.status);
  const activity = percent !== undefined
    ? `${percent}% complete`
    : bytes !== undefined
      ? `${bytes} downloaded`
      : undefined;
  const progress = activity !== undefined
    ? `${activity}${speed !== undefined ? ` · ${speed}` : ""}`
    : speed ?? known?.detail ?? (downloads.length > 1 ? "Transfers in progress..." : "In progress...");
  const received = percent !== undefined ? `${percent}% · ` : bytes !== undefined ? `${bytes} · ` : "";
  const detail =
    running?.waiting === undefined ? progress : capitalize(`${received}${WAITING_NOTES[running.waiting]}`);
  return {
    tone: "progress",
    label,
    detail,
    ...(percent !== undefined ? { percent } : {}),
  };
};

const notificationPresentation = (notification: PanelNotificationRow | undefined): StatusPresentation | undefined => {
  if (notification === undefined) return undefined;
  const type = notification.type.toLowerCase();
  const label = NOTIFICATION_LABELS[type] ?? humanize(notification.type);
  const tone: StatusTone = /(incomplete|live_part)/u.test(type)
    ? "warning"
    : /(error|fail|interrupt|drm|limit|blocked|unavailable|no_youtube)/u.test(type)
    ? "error"
    : /(complete|success|saved)/u.test(type)
      ? "success"
      : "idle";
  return {
    tone,
    label,
    ...(notification.message !== undefined && notification.message.length > 0
      ? { detail: notification.message }
      : {}),
  };
};

/** Build the status-bar view model. Active transfers win over the latest notification. */
export function statusPresentation(
  downloading: readonly PanelDownloadRow[],
  notifications: readonly PanelNotificationRow[],
): StatusPresentation {
  if (downloading.length > 0) return downloadPresentation(downloading);
  return notificationPresentation(notifications[notifications.length - 1]) ?? { tone: "idle", label: "Ready" };
}
