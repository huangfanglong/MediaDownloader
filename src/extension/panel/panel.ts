/**
 * Panel UI (side panel / popup)..
 *
 * Data contract: the panel renders a plain, serde-encoded `PanelSnapshot` pushed by the service
 * worker (channel 6). Actions are content→service messages (channel 1); the service resolves the
 * media item by tab id + hash so the panel never has to re-send full media objects.
 *
 * Stability rule: the service polls that snapshot every 2 s. Rows are only rebuilt when their
 * *display* signature changes, and never while a native quality/format dropdown is open — otherwise
 * the browser closes the dropdown under the cursor.
 */
import { Channel } from "../../protocol/channels.js";
import {
  MSG,
  makeContentToServiceEnvelope,
  type ContentToServiceName,
  type DoDownloadPayload,
  type MessageEnvelope,
} from "../../protocol/messages.js";
import {
  REBUILD_MESSAGES,
  makePrewarmWorkerEnvelope,
  makeRequestSessionEnvelope,
  type RebuildEnvelope,
} from "../../protocol/rebuild-messages.js";
import { statusPresentation } from "../panel-status.js";
import { BoundedCache } from "../bounded-cache.js";
import { MediaSelections } from "../panel-state.js";
import { QualityProbeTracker, collectPageQuality, type PageQuality } from "../panel-quality.js";
import {
  bitrateLabel,
  decodePanelSnapshot,
  formatLabel,
  panelMediaSignature,
  PREVIEW_WINDOW_SECONDS,
  previewStartSeconds,
  type PanelSnapshot,
} from "../panel-snapshot.js";
import { mountSettingsView } from "./settings-view.js";

interface ChromeRuntimeLike {
  sendMessage(message: unknown): Promise<unknown>;
  onMessage: {
    addListener(listener: (message: unknown) => void): void;
  };
}

interface ChromeExtensionLike {
  getViews?(filter: { type: "popup" }): Window[];
}

interface ChromeScriptingLike {
  executeScript(options: {
    target: { tabId: number; allFrames?: boolean };
    world?: "MAIN" | "ISOLATED";
    func: (...args: never[]) => unknown;
    args?: unknown[];
  }): Promise<Array<{ result?: unknown }>>;
}

const chromeApi = (globalThis as {
  chrome?: {
    runtime?: ChromeRuntimeLike;
    scripting?: ChromeScriptingLike;
    extension?: ChromeExtensionLike;
  };
}).chrome;
const runtime = chromeApi?.runtime;
const scripting = chromeApi?.scripting;
let activeTabId: number | undefined;
let lastSnapshot: PanelSnapshot | undefined;
/** One measurement attempt budget per tab + page; a page is not re-walked for the whole session. */
const qualityProbes = new QualityProbeTracker();
const list = document.getElementById("media-list");
const empty = document.getElementById("empty");
const statusLine = document.getElementById("status");
const statusLabel = document.getElementById("status-label");
const statusDetail = document.getElementById("status-detail");
const statusTrack = document.getElementById("status-track");
const statusFill = document.getElementById("status-fill");
const pageTitle = document.getElementById("page-title");
const cancelButton = document.getElementById("cancel-button") as HTMLButtonElement | null;
const dismissButton = document.getElementById("dismiss-button") as HTMLButtonElement | null;

if (chromeApi?.extension?.getViews?.({ type: "popup" }).includes(window) === true) {
  document.documentElement.classList.add("popup");
}

/** Per-media select values survive a row rebuild (bounded: the panel page lives for a session). */
const SELECTIONS = new MediaSelections();
let lastRowSignature: string | undefined;
let pendingSnapshot: PanelSnapshot | undefined;
/** Latest signed preview URL per media hash, updated on every snapshot. */
const latestPreviews = new Map<string, string>();

/**
 * Fresh for every panel page load. The service answers a poll from an unknown nonce even when the
 * snapshot did not change, so a panel opened after the last push is not left empty.
 */
const PANEL_INSTANCE = createPanelInstance();

function createPanelInstance(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* fall through to a non-crypto id; it only needs to be unique per page load */
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Every outbound message goes through a catalogue builder, so a mistyped name or a payload that
 * drifted from the protocol types fails the typecheck instead of silently reaching the service.
 */
type OutboundEnvelope = MessageEnvelope<ContentToServiceName> | RebuildEnvelope;

function sendToService(envelope: OutboundEnvelope): void {
  void runtime?.sendMessage(envelope).catch(() => undefined);
}

const settingsView = mountSettingsView(sendToService);

function cancelDownloads(downloads: PanelSnapshot["downloading"]): void {
  for (const download of downloads) {
    sendToService(
      makeContentToServiceEnvelope(MSG.contentToService.AbortDownload, { download_id: download.download_id }),
    );
  }
}

/** When this page last started a download, per media row. */
const startedAt = new Map<string, number>();
const CANCEL_GUARD_MS = 1_000;

/** This tab's downloads of a media row. Another tab may be downloading the same media. */
const downloadsOf = (snapshot: PanelSnapshot | undefined, hash: string): PanelSnapshot["downloading"] =>
  snapshot?.downloading.filter((entry) => entry.media_hash === hash && entry.tab_id === snapshot.tab_id) ?? [];

/** A row's button starts its download, or stops it while this tab is downloading it. */
function syncRowButton(button: HTMLButtonElement, snapshot: PanelSnapshot): void {
  const { mediaHash, label = "", disabledReason } = button.dataset;
  if (mediaHash === undefined) return;
  const set = (action: string, text: string, description: string, disabled = false): void => {
    button.dataset.action = action;
    button.disabled = disabled;
    button.textContent = text;
    button.title = disabled ? description : "";
    button.setAttribute("aria-label", description);
  };
  if (downloadsOf(snapshot, mediaHash).length > 0) {
    set("cancel", "Cancel", `Cancel the download of ${label}`);
  } else if (snapshot.downloading.some((entry) => entry.media_hash === mediaHash)) {
    set("busy", "Downloading", `${label} is being downloaded in another tab`, true);
  } else if (disabledReason !== undefined) {
    set("none", "Unavailable", `${label}: ${disabledReason}`, true);
  } else {
    set("download", "Download", `Download ${label}`);
  }
}

function formatDuration(duration: string | number | undefined): string | undefined {
  if (duration === undefined) return undefined;
  if (typeof duration === "string") return duration === "unknown" ? undefined : duration;
  const total = Math.round(duration);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function createThumbnail(mediaWrap: HTMLElement, row: PanelSnapshot["media"][number]): void {
  if (row.thumbnail === undefined || row.thumbnail.length === 0) return;
  const thumbnail = document.createElement("img");
  thumbnail.className = "media-thumb";
  thumbnail.src = row.thumbnail;
  thumbnail.alt = "";
  thumbnail.loading = "lazy";
  // Do not leak the extension origin/page URL to a page-controlled image host.
  thumbnail.referrerPolicy = "no-referrer";
  // Sharp YouTube source is maxresdefault; not every video has it, so degrade gracefully.
  thumbnail.addEventListener("error", () => {
    const current = thumbnail.getAttribute("src") ?? "";
    const fallback =
      current.includes("maxresdefault.jpg")
        ? "sddefault.jpg"
        : current.includes("sddefault.jpg")
          ? "hqdefault.jpg"
          : undefined;
    if (fallback === undefined) {
      thumbnail.remove();
      return;
    }
    thumbnail.src = current.replace(/maxresdefault\.jpg|sddefault\.jpg/u, fallback);
  });
  mediaWrap.append(thumbnail);
}

/** Page-context fetches keep Referer/cookies; Chrome refuses these media URLs from the panel. */
const PREVIEW_PROXY_MAX_BYTES = 262_144;
const PREVIEW_PROXY_TTL_MS = 30_000;
const PREVIEW_PROXY_MAX_ENTRIES = 8;
const proxiedPreviewCache = new BoundedCache<string, string>(
  PREVIEW_PROXY_MAX_ENTRIES,
  PREVIEW_PROXY_TTL_MS,
  (objectUrl) => URL.revokeObjectURL(objectUrl),
);

function needsPagePreviewProxy(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      /\.m4s(?:$|[?#])/iu.test(parsed.pathname) ||
      /(^|\.)bilivideo\.com$/iu.test(parsed.hostname) ||
      /(^|\.)doppiocdn\.(?:net|media)$/iu.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

async function fetchPagePreviewBlob(url: string): Promise<string | undefined> {
  if (scripting === undefined || activeTabId === undefined) return undefined;
  const cached = proxiedPreviewCache.get(url);
  if (cached !== undefined) return cached;
  try {
    const results = await scripting.executeScript({
      target: { tabId: activeTabId },
      world: "MAIN",
      func: async (targetUrl: string, maxBytes: number) => {
        try {
          const response = await fetch(targetUrl, {
            headers: { range: `bytes=0-${maxBytes - 1}` },
            credentials: "include",
            // A preview is not worth being led somewhere nobody has checked.
            redirect: "error",
          });
          if (!response.ok) return undefined;
          const reader = response.body?.getReader();
          if (reader === undefined) return undefined;
          const chunks: Uint8Array[] = [];
          let total = 0;
          while (total < maxBytes) {
            const read = await reader.read();
            if (read.done) break;
            const value = read.value;
            if (value === undefined) break;
            const remaining = maxBytes - total;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            chunks.push(slice);
            total += slice.byteLength;
            if (total >= maxBytes) break;
          }
          await reader.cancel().catch(() => undefined);
          if (total === 0) return undefined;
          const bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          let binary = "";
          const block = 0x8000;
          for (let index = 0; index < bytes.byteLength; index += block) {
            binary += String.fromCharCode(...bytes.subarray(index, index + block));
          }
          return { data: btoa(binary), type: response.headers.get("content-type") ?? "video/mp4" };
        } catch {
          return undefined;
        }
      },
      args: [url, PREVIEW_PROXY_MAX_BYTES],
    });
    const result = results[0]?.result as { data?: unknown; type?: unknown } | undefined;
    if (result === undefined || typeof result.data !== "string") return undefined;
    const binary = atob(result.data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const blob = new Blob([bytes], { type: typeof result.type === "string" ? result.type : "video/mp4" });
    const objectUrl = URL.createObjectURL(blob);
    proxiedPreviewCache.set(url, objectUrl);
    return objectUrl;
  } catch {
    return undefined;
  }
}

function mountHoverPreview(
  mediaWrap: HTMLElement,
  row: PanelSnapshot["media"][number],
  src: string,
  startAtZero = false,
): HTMLVideoElement {
  const preview = document.createElement("video");
  preview.className = "media-preview";
  preview.src = src;
  preview.setAttribute("referrerpolicy", "no-referrer");
  preview.muted = true;
  preview.loop = true;
  preview.playsInline = true;
  preview.autoplay = true;
  if (row.thumbnail !== undefined) preview.poster = row.thumbnail;
  let segmentStart = 0;
  preview.addEventListener("loadedmetadata", () => {
    segmentStart = startAtZero ? 0 : previewStartSeconds(preview.duration);
    if (segmentStart > 0) {
      try {
        preview.currentTime = segmentStart;
      } catch {
        /* seeking unavailable before the first frame; playback will still start */
      }
    }
  });
  preview.addEventListener("timeupdate", () => {
    if (!Number.isFinite(preview.duration)) return;
    if (preview.currentTime >= segmentStart + PREVIEW_WINDOW_SECONDS) {
      try {
        preview.currentTime = segmentStart;
      } catch {
        /* ignore seek failures */
      }
    }
  });
  mediaWrap.append(preview);
  void preview.play().catch(() => undefined);
  return preview;
}

function attachHoverPreview(mediaWrap: HTMLElement, row: PanelSnapshot["media"][number]): void {
  const previewUrl = (): string | undefined => {
    if (latestPreviews.has(row.hash)) return latestPreviews.get(row.hash) || undefined;
    return row.preview;
  };
  if (previewUrl() === undefined) return;
  let proxyStarted = false;
  let hovered = false;
  const attachProxy = async (targetPreview: string): Promise<void> => {
    if (proxyStarted) return;
    proxyStarted = true;
    const objectUrl = await fetchPagePreviewBlob(targetPreview);
    if (objectUrl === undefined || !hovered) return;
    mediaWrap.querySelector("video.media-preview")?.remove();
    mountHoverPreview(mediaWrap, row, objectUrl, true);
  };
  mediaWrap.addEventListener("mouseenter", () => {
    if (mediaWrap.querySelector("video.media-preview") !== null) return;
    hovered = true;
    proxyStarted = false;
    const hoverPreview = previewUrl();
    if (hoverPreview === undefined) return;
    if (needsPagePreviewProxy(hoverPreview)) {
      void attachProxy(hoverPreview);
      return;
    }
    const direct = mountHoverPreview(mediaWrap, row, hoverPreview);
    let settled = false;
    const fallback = (): void => {
      if (settled) return;
      settled = true;
      const currentPreview = previewUrl() ?? hoverPreview;
      void attachProxy(currentPreview);
    };
    direct.addEventListener("loadeddata", () => {
      settled = true;
    });
    direct.addEventListener("error", fallback);
    setTimeout(() => {
      if (!settled && hovered && direct.readyState < 2) fallback();
    }, 1500);
  });
  mediaWrap.addEventListener("mouseleave", () => {
    hovered = false;
    mediaWrap.querySelector("video.media-preview")?.remove();
  });
}

// `unload` is deprecated and skipped when the page can be cached; `pagehide` is the reliable
// teardown event for the preview object URLs this panel creates.
window.addEventListener("pagehide", () => proxiedPreviewCache.clear());
function createSourceControl(row: PanelSnapshot["media"][number]): HTMLElement | undefined {
  const sources = row.sources;
  if (sources === undefined || sources.length === 0) return undefined;
  if (sources.length === 1) {
    const tag = document.createElement("span");
    tag.className = "media-source-tag";
    tag.textContent = sources[0]?.label ?? row.source ?? "FMT";
    tag.title = "Source detected for this media";
    return tag;
  }
  const select = document.createElement("select");
  select.className = "media-source-select";
  select.setAttribute("aria-label", `Download source for ${row.label}`);
  select.title = "Download source: FMT is the direct format stream; HLS is the segmented manifest";
  for (const source of sources) {
    const option = document.createElement("option");
    option.value = source.value;
    option.textContent = source.label;
    select.append(option);
  }
  const saved = SELECTIONS.get(row.hash)?.source;
  select.value = saved !== undefined && sources.some((source) => source.value === saved) ? saved : "fmt";
  select.addEventListener("change", () => SELECTIONS.save(row.hash, { source: select.value }));
  return select;
}

function createSelectors(
  row: PanelSnapshot["media"][number],
  details: HTMLElement,
): { qualitySelect?: HTMLSelectElement; formatSelect: HTMLSelectElement } {
  const saved = SELECTIONS.get(row.hash);

  let qualitySelect: HTMLSelectElement | undefined;
  if (row.variants !== undefined && row.variants.length > 0) {
    qualitySelect = document.createElement("select");
    qualitySelect.className = "media-quality";
    qualitySelect.setAttribute("aria-label", `Quality for ${row.label}`);
    qualitySelect.title =
      row.variants.length > 1
        ? "Quality: codec, resolution and approximate rendition bitrate"
        : "Quality: only one rendition was detected";
    for (const variant of row.variants) {
      const option = document.createElement("option");
      option.value = String(variant.index);
      option.textContent = variant.label;
      option.title = variant.container !== undefined
        ? `Saved as ${variant.container.toUpperCase()} unless you choose another format`
        : "Approximate average bitrate of this rendition (not the measured download speed)";
      qualitySelect.append(option);
    }
    qualitySelect.value =
      saved?.quality ?? String(row.preferred_variant ?? qualitySelect.options[0]?.value ?? "0");
    if (qualitySelect.selectedIndex < 0) qualitySelect.selectedIndex = 0;
    qualitySelect.addEventListener("change", () => SELECTIONS.save(row.hash, { quality: qualitySelect?.value ?? "0" }));
    details.append(qualitySelect);
  }

  const formatSelect = document.createElement("select");
  formatSelect.className = "media-quality";
  formatSelect.setAttribute("aria-label", `Output format for ${row.label}`);
  const selectedVariant = (): { container?: string } | undefined =>
    row.variants?.find((variant) => String(variant.index) === (qualitySelect?.value ?? "0"));
  const autoOption = document.createElement("option");
  autoOption.value = "";
  let mp4Option: HTMLOptionElement | undefined;
  const syncAutoLabel = (): void => {
    const container = selectedVariant()?.container;
    autoOption.textContent = container === "m2ts"
      ? "M2TS (original)"
      : container !== undefined
        ? `Auto (${container.toUpperCase()})`
        : "Auto (native)";
    formatSelect.title = container === "m2ts"
      ? "M2TS keeps the original stream. MP4 losslessly remuxes it when conversion is available"
      : container !== undefined
        ? `Output format (Auto = ${container.toUpperCase()})`
        : "Output format (Auto = the selected rendition's native container)";
    if (mp4Option !== undefined) {
      mp4Option.textContent = container === "m2ts" ? "MP4 (lossless remux)" : "MP4";
    }
  };
  formatSelect.append(autoOption);
  for (const [value, label] of [
    ["mp4", "MP4"],
    ["mkv", "MKV"],
    ["webm", "WebM"],
    ["mp3", "MP3 (audio)"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    if (value === "mp4") mp4Option = option;
    formatSelect.append(option);
  }
  syncAutoLabel();
  formatSelect.value = saved?.format ?? "";
  formatSelect.addEventListener("change", () => SELECTIONS.save(row.hash, { format: formatSelect.value }));
  qualitySelect?.addEventListener("change", syncAutoLabel);
  details.append(formatSelect);

  return { ...(qualitySelect !== undefined ? { qualitySelect } : {}), formatSelect };
}

function renderRows(snapshot: PanelSnapshot): void {
  if (!list) return;
  list.textContent = "";
  for (const row of snapshot.media) {
    const item = document.createElement("li");
    item.className = "media-row";
    item.dataset.mediaHash = row.hash;

    const mediaWrap = document.createElement("div");
    mediaWrap.className = "media-thumb-wrap";
    createThumbnail(mediaWrap, row);
    attachHoverPreview(mediaWrap, row);
    if (mediaWrap.childElementCount > 0 || row.preview !== undefined) item.append(mediaWrap);

    const details = document.createElement("div");
    details.className = "media-details";
    const titleLine = document.createElement("div");
    titleLine.className = "media-title-line";
    const sourceControl = createSourceControl(row);
    if (sourceControl !== undefined) titleLine.append(sourceControl);
    const label = document.createElement("span");
    label.className = "media-label";
    label.textContent = row.label;
    titleLine.append(label);
    const meta = document.createElement("span");
    meta.className = "media-meta";
    const bits = [formatLabel(row), formatDuration(row.duration)].filter(
      (bit): bit is string => typeof bit === "string" && bit.length > 0,
    );
    meta.textContent = bits.join(" · ");
    details.append(titleLine, meta);

    const selectors = row.download_disabled_reason === undefined ? createSelectors(row, details) : undefined;
    const qualitySelect = selectors?.qualitySelect;
    const formatSelect = selectors?.formatSelect;
    for (const text of [row.muxNote, row.liveNote, row.download_disabled_reason]) {
      if (text === undefined) continue;
      const note = document.createElement("span");
      note.className = "media-note";
      note.textContent = text;
      details.append(note);
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "media-download";
    button.dataset.mediaHash = row.hash;
    button.dataset.label = row.label;
    if (row.download_disabled_reason !== undefined) button.dataset.disabledReason = row.download_disabled_reason;
    syncRowButton(button, snapshot);
    button.addEventListener("click", () => {
      const running = downloadsOf(lastSnapshot, row.hash);
      if (running.length > 0) {
        // The second click of a double click lands on what has just become the Cancel button.
        if (Date.now() - (startedAt.get(row.hash) ?? 0) >= CANCEL_GUARD_MS) cancelDownloads(running);
        return;
      }
      startedAt.set(row.hash, Date.now());
      const tabId = lastSnapshot?.tab_id;
      // A row only exists while a tab is active; the guard keeps a stale render from sending an
      // unaddressable command.
      if (tabId === undefined) return;
      const sourceSelect = titleLine.querySelector<HTMLSelectElement>("select.media-source-select");
      const selectedSource = sourceSelect?.value;
      const payload: DoDownloadPayload = {
        tab_id: tabId,
        media_hash: row.hash,
        // A one-option quality select is informational; omit it so the saved/default rendition
        // settings still apply. A real choice (2+ options) overrides them.
        ...(qualitySelect !== undefined && qualitySelect.options.length > 1
          ? { preferred_entry: Number(qualitySelect.value) }
          : {}),
        ...(formatSelect !== undefined && formatSelect.value !== "" ? { output_format: formatSelect.value } : {}),
        ...(selectedSource === "fmt" || selectedSource === "hls" || selectedSource === "dash"
          ? { source: selectedSource }
          : {}),
      };
      sendToService(makeContentToServiceEnvelope(MSG.contentToService.DoDownload, payload));
    });

    item.append(details, button);
    list.append(item);
  }
}

function renderStatus(snapshot: PanelSnapshot): void {
  if (!statusLine || !statusLabel || !statusDetail || !statusTrack || !statusFill || !cancelButton) return;
  const presentation = statusPresentation(snapshot.downloading, snapshot.notifications);
  statusLine.dataset.tone = presentation.tone;
  statusLabel.textContent = presentation.label;
  statusDetail.textContent = presentation.detail ?? "";

  statusDetail.title = presentation.detail ?? "";

  // The rows stop single downloads; this button also reaches those of other tabs.
  const activeDownloads = snapshot.downloading.length;
  cancelButton.hidden = activeDownloads === 0;
  cancelButton.textContent = activeDownloads > 1 ? "Cancel all" : "Cancel";
  if (dismissButton) dismissButton.hidden = activeDownloads > 0 || snapshot.notifications.length === 0;

  if (presentation.percent !== undefined) {
    statusTrack.hidden = false;
    statusTrack.setAttribute("aria-valuenow", String(presentation.percent));
    statusTrack.setAttribute("aria-valuetext", `${presentation.percent}% complete`);
    statusFill.style.width = `${presentation.percent}%`;
  } else {
    statusTrack.hidden = true;
    statusTrack.removeAttribute("aria-valuenow");
    statusTrack.removeAttribute("aria-valuetext");
    statusFill.style.width = "0%";
  }
}

/** First frame that reported a usable video wins; results are page-supplied values. */
function parseProbeResults(results: Array<{ result?: unknown }>): PageQuality | undefined {
  for (const entry of results) {
    const result = entry.result as { width?: unknown; height?: unknown; bitrate?: unknown } | null | undefined;
    if (result === null || typeof result !== "object") continue;
    if (typeof result.width !== "number" || typeof result.height !== "number") continue;
    const width = Math.round(result.width);
    const height = Math.round(result.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;
    const bitrate = typeof result.bitrate === "number" && Number.isFinite(result.bitrate) && result.bitrate > 0
      ? result.bitrate
      : undefined;
    return { width, height, ...(bitrate !== undefined ? { bitrate } : {}) };
  }
  return undefined;
}

function scheduleQualityProbe(snapshot: PanelSnapshot): void {
  const tabId = snapshot.tab_id;
  if (tabId === undefined || scripting === undefined) return;
  if (!qualityProbes.shouldProbe(snapshot, Date.now())) return;
  void scripting
    .executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      // Serialized into the page: the function must stay self-contained (no module captures).
      func: collectPageQuality,
    })
    .then((results) => {
      const quality = parseProbeResults(results);
      if (quality === undefined) return;
      if (!qualityProbes.resolve(tabId, quality, snapshot.page_url)) return;
      if (lastSnapshot?.tab_id !== tabId || lastSnapshot?.page_url !== snapshot.page_url) return;
      console.info("[media-downloader] measured page quality", quality.width, quality.height, quality.bitrate ?? "");
      if (lastSnapshot !== undefined) render(lastSnapshot);
    })
    .catch(() => undefined);
}

function enrichRowsWithMeasuredQuality(snapshot: PanelSnapshot): PanelSnapshot {
  const quality = qualityProbes.measuredQuality;
  if (quality === undefined) return snapshot;
  return {
    ...snapshot,
    media: snapshot.media.map((row) => {
      const variant = row.variants?.[0];
      if (row.variants?.length !== 1 || variant === undefined) return row;
      const hasResolution = /\d{2,5}[xX]\d{2,5}|\d{3,4}p/u.test(variant.label);
      const hasBitrate = /\d+(?:\.\d+)?(?:KB|MB)\/s/u.test(variant.label);
      if (hasResolution && hasBitrate) return row;
      const parts = [variant.label];
      if (!hasResolution) parts.push(`${quality.width}x${quality.height}`);
      const measuredBitrate = bitrateLabel(quality.bitrate);
      if (!hasBitrate && measuredBitrate !== undefined) parts.push(measuredBitrate);
      return { ...row, variants: [{ ...variant, label: parts.join(" · ") }] };
    }),
  };
}

/** The mouse button went down on a row and is not up again. */
let isPressed = false;

/** Replacing the rows now would close an open dropdown, or swallow the click that has just begun. */
function rowsInUse(): boolean {
  const { activeElement } = document;
  return isPressed || (activeElement instanceof HTMLSelectElement && list?.contains(activeElement) === true);
}

function flushPending(): void {
  if (pendingSnapshot === undefined || rowsInUse()) return;
  const snapshot = enrichRowsWithMeasuredQuality(pendingSnapshot);
  pendingSnapshot = undefined;
  rememberPreviews(snapshot);
  lastRowSignature = panelMediaSignature(snapshot.media);
  renderRows(snapshot);
  if (empty) empty.hidden = snapshot.media.length > 0;
  renderStatus(snapshot);
}

function rememberPreviews(snapshot: PanelSnapshot): void {
  for (const row of snapshot.media) latestPreviews.set(row.hash, row.preview ?? "");
}

function syncRowButtons(snapshot: PanelSnapshot): void {
  if (!list) return;
  for (const button of Array.from(list.querySelectorAll<HTMLButtonElement>("button.media-download"))) {
    syncRowButton(button, snapshot);
  }
}

function render(snapshot: PanelSnapshot): void {
  lastSnapshot = snapshot;
  activeTabId = snapshot.tab_id;
  rememberPreviews(snapshot);
  if (snapshot.settings !== undefined) settingsView.update(snapshot.settings);
  scheduleQualityProbe(snapshot);
  const enriched = enrichRowsWithMeasuredQuality(snapshot);
  if (!list || !empty || !statusLine || !pageTitle) return;
  pageTitle.textContent = snapshot.page_title ?? snapshot.page_url ?? "No page";
  const signature = panelMediaSignature(enriched.media);
  if (signature !== lastRowSignature) {
    if (rowsInUse()) {
      pendingSnapshot = snapshot;
    } else {
      lastRowSignature = signature;
      renderRows(enriched);
      empty.hidden = enriched.media.length > 0;
    }
  } else {
    // Returning to the already-rendered signature drops any older deferred snapshot.
    pendingSnapshot = undefined;
    empty.hidden = enriched.media.length > 0;
  }
  syncRowButtons(snapshot);
  renderStatus(snapshot);
}

list?.addEventListener("focusout", () => {
  // Native dropdown closed: apply any snapshot that arrived while it was open.
  setTimeout(flushPending, 0);
});

list?.addEventListener("pointerdown", () => {
  isPressed = true;
});
for (const [target, type] of [[document, "pointerup"], [document, "pointercancel"], [window, "blur"]] as const) {
  target.addEventListener(type, () => {
    isPressed = false;
    // The click itself follows at once and needs the button it began on.
    setTimeout(flushPending, 0);
  });
}

// cancel button handler
cancelButton?.addEventListener("click", () => {
  if (!lastSnapshot) return;
  cancelDownloads(lastSnapshot.downloading);
  // Immediately hide the button to prevent double-clicks
  if (cancelButton) cancelButton.hidden = true;
});

dismissButton?.addEventListener("click", () => {
  sendToService(makeContentToServiceEnvelope(MSG.contentToService.RmNotificationsAll, null));
  dismissButton.hidden = true;
});

runtime?.onMessage.addListener((message: unknown) => {
  const envelope = message as { msg?: { name?: string; data?: unknown }; channel?: number };
  if (envelope?.channel !== Channel.FromServiceToContent) return;
  if (envelope.msg?.name !== REBUILD_MESSAGES.SessionSnapshot) return;
  const snapshot = decodePanelSnapshot(envelope.msg.data);
  if (snapshot === undefined) {
    // Not a snapshot this build understands: keep the current rows instead of throwing in the
    // listener and freezing the panel on every subsequent push.
    console.warn("[media-downloader] ignoring a panel snapshot with an unexpected shape");
    return;
  }
  render(snapshot);
});

sendToService(makePrewarmWorkerEnvelope());
sendToService(makeRequestSessionEnvelope(PANEL_INSTANCE));

// The worker pushes snapshots on changes; this poll covers messages lost while it was asleep.
setInterval(() => sendToService(makeRequestSessionEnvelope(PANEL_INSTANCE)), 2000);
