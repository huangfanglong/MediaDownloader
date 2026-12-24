/**
 * What the user is told about a finished download. A file that is not the whole media must never
 * read "Download complete": that is the only moment the user can still do something about it.
 */
import type { DownloadPlan, IncompleteReason, TransferOutcome } from "../core/types.js";
import { composeFilename } from "../transfer/save.js";
import type { NotificationRecord } from "./session-state.js";

export interface DownloadReport {
  notification: Pick<NotificationRecord, "type" | "message">;
  /** Title of the desktop notification. */
  title: string;
}

/** `75` -> `1:15`, `3675` -> `1:01:15`. */
export function clockTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const two = (value: number): string => String(value).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  return hours > 0 ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

function describe(reason: IncompleteReason): string {
  switch (reason.kind) {
    case "live_window": {
      const length = reason.seconds === undefined ? "" : ` (${clockTime(reason.seconds)})`;
      return `only the part that was available${length}`;
    }
    case "dropped_streams": {
      const streams = reason.streams.length > 0 ? reason.streams.join(" and ") : "subtitles or attachments";
      return `its ${streams} do not fit into this format`;
    }
    case "missing_segments": {
      const time = reason.seconds === undefined ? "" : `, about ${clockTime(reason.seconds)}`;
      return `${reason.missing} of ${reason.total} parts could not be downloaded${time}`;
    }
  }
}

export function reportFinished(plan: DownloadPlan, outcome: TransferOutcome): DownloadReport {
  // Name the file that was saved: the worker may have produced another container than planned.
  const filename = composeFilename({ ...plan, extension: outcome.output_extension ?? plan.extension });
  const reasons = outcome.incomplete ?? [];
  if (reasons.length === 0) {
    return { notification: { type: "download_success", message: filename }, title: "Download complete" };
  }
  const message = `${filename}: ${reasons.map(describe).join("; ")}`;
  return reasons.every((reason) => reason.kind === "live_window")
    ? { notification: { type: "download_live_part", message }, title: "Part of a live stream saved" }
    : { notification: { type: "download_incomplete", message }, title: "Download incomplete" };
}
