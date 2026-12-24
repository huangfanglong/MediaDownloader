import type { DownloadPlan } from "../core/types.js";
import { isSafePathComponent } from "../naming/safe-path.js";
import { isMediaOutputExtension } from "../transfer/media-extensions.js";
import { composeFilename } from "../transfer/save.js";

/** Validate a plan before it can reach the download queue (review 3.3). */
export function validateDownloadPlan(plan: DownloadPlan): string | undefined {
  if (plan === null || typeof plan !== "object") return "Malformed download plan";
  if (!(plan.url instanceof URL)) return "Malformed media URL";
  if (plan.url.protocol !== "http:" && plan.url.protocol !== "https:") return "Unsupported media URL scheme";
  if (plan.url_audio !== undefined && plan.url_audio.protocol !== "http:" && plan.url_audio.protocol !== "https:") {
    return "Unsupported audio URL scheme";
  }
  if (typeof plan.extension !== "string" || !isMediaOutputExtension(plan.extension)) {
    return "Unsupported output extension";
  }
  const subdir = plan.subdir;
  // Path traversal needs a path separator: a folder name may legitimately contain two dots
  // ("Season 1..2", a title ending in an ellipsis). Only a real `..`/`.` segment is unsafe.
  const hasTraversalSegment = subdir.split("/").some((segment) => segment === ".." || segment === ".");
  if (hasTraversalSegment || subdir.startsWith("/") || subdir.includes("\\")) return "Unsafe download directory";
  if (/[\r\n\0]/u.test(subdir)) return "Unsafe download directory";
  const basename = typeof plan.good_basename === "string" ? plan.good_basename : "";
  if (basename.length === 0 || basename.length > 190) return "Unsafe filename";
  // Internal dots are valid in a filename (titles commonly end with an ellipsis). Path
  // traversal needs a separator; the subdir check above handles traversal components.
  if (basename.includes("/") || basename.includes("\\")) {
    return "Unsafe filename";
  }
  if (/[\r\n\0]/u.test(basename)) return "Unsafe filename";
  // Chrome validates the composed relative path with its portable filename rules before the
  // download starts (and refuses it with "Invalid filename"). Checking here fails the download
  // before the transfer instead of after it; names are normally repaired upstream, so this
  // guards plans built by anything that bypasses the naming layer.
  const composed = composeFilename(plan);
  const composedSegments = composed.split("/");
  const composedBasename = composedSegments.pop() ?? "";
  if (!isSafePathComponent(composedBasename)) return "Unsafe filename";
  if (composedSegments.some((segment) => segment.length > 0 && !isSafePathComponent(segment))) {
    return "Unsafe download directory";
  }
  return undefined;
}
