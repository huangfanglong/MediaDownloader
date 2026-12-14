/**
 * Basename rendering from a materialised smart-naming rule.
 *
 * Evidence: service worker `Ar` (analysis/pretty/service__main.js.pretty.js lines 9437-9464;
 * original artifact bytes ~200k). Placeholder semantics are reproduced exactly:
 *
 *  - `%title`    first of media title, page title, media filename (trimmed)
 *  - `%hostname` the second-level label of the media host ("" for single-label hosts)
 *  - `%selector` the page element value resolved by the rule's CSS selector
 *
 * A placeholder with no value is removed together with one preceding space, dash or underscore.
 * If the template ends up empty, the raw title / hostname is used. The result is sanitised, cut
 * to the rule's `max_length`, run through the rule's replacements, then sanitised and cut again;
 * the final basename is repaired into Chrome's portable filename rules (reserved device names)
 * by `safe-path.ts`.
 */
import { sanitizeName } from "./sanitize.js";
import { repairBasename } from "./safe-path.js";
import type { MaterializedRule } from "./rules.js";

export interface NameMediaLike {
  /** Media-level title, when the extractor provided one. */
  title?: string;
  /** Media-level filename, when the extractor provided one. */
  filename?: string;
}

export interface NameMetaLike {
  /** Tab/page title captured at discovery time. */
  title?: string;
  /** Page URL; only its host is used here. */
  url?: string;
}

export interface RenderedName {
  basename: string;
  subdir: string;
}

const PLACEHOLDERS = ["%title", "%hostname", "%selector"] as const;

/** Second-level label of a URL host, e.g. `example` for `www.example.com`; "" when absent. */
export function hostnameLabel(url: string | undefined): string | undefined {
  if (!url) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/\.+$/u, "");
  } catch {
    return undefined;
  }
  if (
    host.length === 0 ||
    host.includes(":") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)
  ) {
    return undefined;
  }
  const labels = host.split(".");
  return labels.length < 2 ? undefined : labels[labels.length - 2];
}

/** Pick the first non-empty title; an empty media title must not erase the page title. */
function pickTitle(media: NameMediaLike, meta: NameMetaLike, forceDocTitle = false): string | undefined {
  const candidates = forceDocTitle
    ? [meta.title, media.title, media.filename]
    : [media.title, meta.title, media.filename];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/**
 * Render the final basename and subdirectory for a download.
 * `rule.subdir` is already prefixed with the configured download directory.
 */
export function renderBasename(
  media: NameMediaLike,
  meta: NameMetaLike,
  rule: MaterializedRule,
): RenderedName {
  const title = pickTitle(media, meta, rule.force_doc_title);
  const hostname = hostnameLabel(meta.url);

  const values: Record<string, string | undefined> = {
    [PLACEHOLDERS[0]]: title,
    [PLACEHOLDERS[1]]: hostname,
    [PLACEHOLDERS[2]]: rule.selector ?? undefined,
  };
  // One pass: values inserted for a placeholder are never scanned again, and a function
  // replacement keeps `$` sequences in page titles literal.
  const template = rule.template.replace(
    /([ _-]?)(%title|%hostname|%selector)/gu,
    (_match, separator: string, placeholder: string) => {
      const value = values[placeholder];
      return value ? `${separator}${value}` : "";
    },
  );

  let basename = template || title || hostname || "";
  basename = sanitizeName(basename).substring(0, rule.max_length);
  for (const replacement of rule.replace) basename = basename.replaceAll(replacement.from, replacement.to);
  basename = sanitizeName(basename).substring(0, rule.max_length);
  // Truncation and replacement rules can turn a fine title into a reserved device name,
  // which Chrome refuses at download time even with the media extension appended. Repair
  // after the last cut, before the plan stores the basename.
  basename = repairBasename(basename);

  return { basename, subdir: rule.subdir };
}
