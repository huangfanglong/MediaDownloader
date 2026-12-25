/**
 * ISOLATED-world content script: bridges the page-world hook and the service worker.
 *
 * It speaks to the page hook of the same document (see page-bridge.ts, channels 4/5) and to the
 * service worker over `chrome.runtime.sendMessage` with channel 0. It turns page hints into
 * media items and posts them as `on_media`.
 *
 * Hint kinds map onto the same item types the network sniffer produces, so the service worker's
 * manifest enrichment, planning and transfer layers work unchanged:
 *   hls  -> `m3u8` candidate (enriched into `m3u8_playlist` by the service)
 *   dash -> `mpd_playlist`
 *   file -> `http_playlist` with a single direct entry
 */
import { Channel, cyrb53 } from "../protocol/channels.js";
import { MSG } from "../protocol/messages.js";
import { REBUILD_MESSAGES, RELAY_MESSAGES, type MediaStreamAck } from "../protocol/rebuild-messages.js";
import { encode } from "../protocol/serde.js";
import { err, ok } from "../core/option.js";
import type { MediaItem, PlaylistEntry, WaitReason } from "../core/types.js";
import { declaredSize } from "../transfer/declared-size.js";
import { bytesForRange, checkRangeResponse, parseContentRange } from "../transfer/range-integrity.js";
import { MAX_CAPTURED_URL_LENGTH } from "../transfer/capture-limits.js";
import { Outage } from "../transfer/outage.js";
import { CONNECTION_LOST, SERVER_UNREACHABLE, httpError, networkError, readError } from "../transfer/retry.js";
import { StallWatch } from "../transfer/stall-watch.js";
import {
  PAGE_ON_MEDIA_HINTS,
  PAGE_REQUEST_MEDIA_HINTS,
  classifyHintUrl,
  fileHintRank,
  fileIdentity,
  instagramAssetKey,
  type HintVariant,
  type PageMediaHint,
} from "./media-hint.js";
import type { Envelope } from "./gateways.js";
import { offerPageBridge, type PageBridge } from "./page-bridge.js";

export { PAGE_REQUEST_MEDIA_HINTS, PAGE_ON_MEDIA_HINTS };
export type { PageMediaHint };

/**
 * Stable identity for YouTube media: page video id + video/audio itags.
 *
 * Every InnerTube response signs the same tracks with a new `expire`/`sig`/`id=o-...` query, so
 * URL-based hashes would create a duplicate panel row every time the page is re-queried.
 */
export function youtubeMediaIdentity(initiator: URL): string | undefined {
  try {
    if (!/(^|\.)youtube\.com$/u.test(initiator.hostname) && !/(^|\.)youtu\.be$/u.test(initiator.hostname)) {
      return undefined;
    }
    let videoId = initiator.searchParams.get("v") ?? undefined;
    if (videoId === undefined) {
      const shorts = /\/(?:shorts|live|embed|v)\/([\w-]{6,})/u.exec(initiator.pathname);
      if (shorts?.[1] !== undefined) videoId = shorts[1];
      else if (/(^|\.)youtu\.be$/u.test(initiator.hostname)) videoId = initiator.pathname.split("/")[1];
    }
    if (videoId === undefined || videoId.length === 0) return undefined;
    // One panel row per video; quality selection happens on the item's playlist entries.
    return `yt:${videoId}`;
  } catch {
    return undefined;
  }
}

/** Build the media item the adapter reports for one page hint. */
export function itemFromHint(hint: PageMediaHint, pageUrl: string): MediaItem | undefined {
  let initiator: URL;
  try {
    initiator = new URL(pageUrl);
  } catch {
    return undefined;
  }
  let classified: ReturnType<typeof classifyHintUrl>;
  if (hint.allow_segment === true && hint.kind === "file") {
    try {
      const parsed = new URL(hint.url, pageUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") classified = { url: parsed.href, kind: "file" };
    } catch {
      /* fall through to the normal classifier */
    }
  }
  classified ??= classifyHintUrl(hint.url, pageUrl);
  if (!classified) return undefined;
  const url = new URL(classified.url);

  const headers = new Headers();
  // The page URL is the natural referer for CDN fetches; YouTube/Instagram require it in places.
  // Treat every page-controlled header value as untrusted: no control characters, no throw, and
  // only an address of the page's own site - it becomes the Referer and Origin of our requests, so
  // a page could otherwise make them look like they come from somewhere else.
  const ownReferer = (() => {
    if (typeof hint.referer !== "string" || /[\r\n\0]/u.test(hint.referer)) return undefined;
    try {
      return new URL(hint.referer, initiator.href).origin === initiator.origin ? hint.referer : undefined;
    } catch {
      return undefined;
    }
  })();
  const referer = ownReferer !== undefined && ownReferer.length > 0 ? ownReferer : initiator.href;
  try {
    headers.set("referer", referer);
  } catch {
    headers.set("referer", initiator.href);
  }
  if (ownReferer !== undefined) {
    try {
      const parsed = new URL(ownReferer, initiator.href);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== "null") {
        headers.set("origin", parsed.origin);
      }
    } catch {
      /* malformed page referer: keep the page referer only */
    }
  }

  // Label single-track candidates so a silent/audio download is not surprising.
  const rank = fileHintRank(url);
  const trackLabel = rank === 3 ? "single track" : rank === 2 ? "audio only" : undefined;
  const displayTitle =
    hint.title !== undefined && trackLabel !== undefined ? `${hint.title} (${trackLabel})` : hint.title;

  let previewUrl: URL | undefined;
  if (hint.preview !== undefined) {
    try {
      const candidate = new URL(hint.preview, pageUrl);
      if (candidate.protocol === "http:" || candidate.protocol === "https:") previewUrl = candidate;
    } catch {
      /* ignore malformed previews */
    }
  }

  let hlsUrl: URL | undefined;
  if (hint.hls_url !== undefined) {
    try {
      const candidate = new URL(hint.hls_url, pageUrl);
      if (candidate.protocol === "http:" || candidate.protocol === "https:") hlsUrl = candidate;
    } catch {
      /* ignore malformed alternatives */
    }
  }

  let thumbnailUrl: URL | undefined;
  if (hint.thumbnail !== undefined) {
    try {
      const candidate = new URL(hint.thumbnail, pageUrl);
      if (candidate.protocol === "http:" || candidate.protocol === "https:") thumbnailUrl = candidate;
    } catch {
      /* ignore malformed thumbnails */
    }
  }

  const instagramIdentity = (() => {
    if (/(^|\.)instagram\.com$/u.test(initiator.hostname) === false) return undefined;
    const asset = instagramAssetKey(url.href);
    if (asset !== undefined) return `ig:asset:${asset}`;
    // No efg tag: the CDN path is stable while the signed query rotates. Do not use the post
    // shortcode here; a carousel/feed post can contain several distinct direct assets.
    return `ig:path:${url.origin}${url.pathname}`;
  })();
  const stableIdentity =
    youtubeMediaIdentity(initiator) ??
    (typeof hint.identity === "string" && hint.identity.length > 0 ? hint.identity : undefined) ??
    instagramIdentity;
  const base: MediaItem = {
    type: "http_playlist",
    // YouTube signs every player response differently; identity is video + track itags, not URL.
    hash: `media_hash_${cyrb53(stableIdentity ?? url.href)}`,
    is_youtube: /(^|\.)youtube\.com$/u.test(initiator.hostname) || /(^|\.)youtu\.be$/u.test(initiator.hostname),
    sent_headers: headers,
    initiator,
    ...(thumbnailUrl !== undefined ? { thumbnail_url: thumbnailUrl } : {}),
    ...(previewUrl !== undefined ? { preview_url: previewUrl } : {}),
    ...(hlsUrl !== undefined ? { hls_url: hlsUrl } : {}),
    discovery_timestamp_ms: Date.now(),
    cache: "default",
    ...(hint.durationSeconds !== undefined && Number.isFinite(hint.durationSeconds)
      ? { duration: hint.durationSeconds }
      : {}),
    ...(displayTitle !== undefined ? { title: displayTitle } : {}),
    ...(hint.rendered_width !== undefined ? { rendered_width: hint.rendered_width } : {}),
    ...(hint.rendered_height !== undefined ? { rendered_height: hint.rendered_height } : {}),
    ...(hint.estimated_bitrate !== undefined ? { estimated_bitrate: hint.estimated_bitrate } : {}),
  };

  if (classified.kind === "hls") {
    return {
      ...base,
      type: "m3u8",
      master_url: url,
      url,
      demuxer: "mp4",
    };
  }
  if (classified.kind === "dash") {
    return {
      ...base,
      type: "mpd_playlist",
      master_url: url,
    };
  }

  const identity = fileIdentity(url);
  const pairSources =
    hint.variants !== undefined && hint.variants.length > 0
      ? hint.variants
      : hint.audio_url !== undefined
        ? [{ url: url.href, audio_url: hint.audio_url }]
        : [];
  if (pairSources.length > 0) {
    const entries: PlaylistEntry[] = [];
    for (const variant of pairSources) {
      let videoUrl: URL;
      try {
        videoUrl = new URL(variant.url, pageUrl);
      } catch {
        continue;
      }
      if (videoUrl.protocol !== "http:" && videoUrl.protocol !== "https:") continue;
      let audioUrl: URL | false = false;
      if (variant.audio_url !== undefined) {
        try {
          const parsed = new URL(variant.audio_url, pageUrl);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") audioUrl = parsed;
        } catch {
          audioUrl = false;
        }
      }
      const demuxer =
        variant.demuxer ?? (typeof variant.mime === "string" && /webm/iu.test(variant.mime) ? "webm" : "mp4");
      entries.push({
        demuxer,
        quality: {
          ...(variant.height !== undefined
            ? { size: { height: variant.height, ...(variant.width !== undefined ? { width: variant.width } : {}) } }
            : {}),
          ...(variant.bitrate !== undefined ? { bitrate: variant.bitrate } : {}),
        },
        ...(variant.size !== undefined ? { size: variant.size } : {}),
        av: { video: videoUrl, audio: audioUrl },
      });
    }
    if (entries.length === 0) return undefined;
    // Native container of the default rendition; per-entry demuxers drive the plan container.
    const nativeDemuxer = entries[0]?.demuxer ?? "mp4";
    return {
      ...base,
      type: "http_playlist",
      libav_demuxer: nativeDemuxer,
      extension: nativeDemuxer === "webm" ? "webm" : "mp4",
      supports_byte_ranges: true,
      playlist: entries,
    };
  }
  return {
    ...base,
    type: "http_playlist",
    playlist: [
      {
        demuxer: identity.demuxer,
        quality: {},
        av: { video: url, audio: false },
      },
    ],
    extension: identity.extension,
    libav_demuxer: identity.demuxer,
    supports_byte_ranges: false,
  };
}

/** Bytes -> base64 without blowing the call stack on large chunks. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

/**
 * Fetch media in the page's own context and stream it to the service worker.
 *
 * Runs in the ISOLATED world, so the request carries the page's origin/credentials/CORS
 * allowances — exactly the context whose requests the CDN already accepts.
 */
export async function handleMediaStreamRequest(
  runtime: RuntimeLike,
  data: { request_id: string; url: string },
): Promise<void> {
  /** Bounded ranges: googlevideo rejects plain GETs and open-ended ranges. */
  const RANGE_BYTES = 2 * 1024 * 1024;
  const MESSAGE_CHUNK_BYTES = 512 * 1024;
  /**
   * Every chunk needs the consumer's explicit verdict. A resolved `sendMessage` only means the
   * message reached some extension context, not that the bytes were consumed: the relay must stop
   * when the service worker no longer owns the request (restart, timeout, failure, cancellation).
   */
  const sendRelay = async (message: Envelope): Promise<boolean> => {
    try {
      const response = (await runtime.sendMessage(message)) as MediaStreamAck | undefined;
      return response?.accepted === true;
    } catch {
      return false;
    }
  };
  /** Stream an ignored-range whole-object response in bounded chunks without buffering it. */
  const relayWholeBody = async (
    response: Response,
    expected: number | undefined,
  ): Promise<number | undefined> => {
    const sendBytes = async (bytes: Uint8Array): Promise<boolean> => {
      for (let inner = 0; inner < bytes.length; inner += MESSAGE_CHUNK_BYTES) {
        const slice = bytes.subarray(inner, Math.min(inner + MESSAGE_CHUNK_BYTES, bytes.length));
        const sent = await sendRelay({
          msg: {
            name: RELAY_MESSAGES.MediaStreamChunk,
            data: {
              request_id: data.request_id,
              data: bytesToBase64(slice),
              ...(expected === undefined ? {} : { total: expected }),
            },
          },
          channel: Channel.FromInjectedToService,
        });
        if (!sent) return false;
      }
      return true;
    };
    const reader = response.body?.getReader?.();
    let received = 0;
    if (reader === undefined) {
      const value = new Uint8Array(await response.arrayBuffer());
      if (expected !== undefined && value.length > expected) {
        throw new Error(`whole-object response exceeds ${expected} bytes`);
      }
      if (!(await sendBytes(value))) return undefined;
      return value.length;
    }
    try {
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        if (read.value === undefined) continue;
        received += read.value.byteLength;
        if (expected !== undefined && received > expected) {
          throw new Error(`whole-object response exceeds ${expected} bytes`);
        }
        if (!(await sendBytes(read.value))) return undefined;
      }
    } finally {
      await reader.cancel?.().catch(() => undefined);
    }
    return received;
  };
  /** Aborted once the service does not want the file any more. */
  const unwanted = new AbortController();
  const reportWaiting = (reason: WaitReason): void => {
    void sendRelay({
      msg: { name: RELAY_MESSAGES.MediaStreamWaiting, data: { request_id: data.request_id, reason } },
      channel: Channel.FromInjectedToService,
    }).then((isWanted) => {
      if (!isWanted) unwanted.abort();
    });
  };
  let isLost = false;
  try {
    let offset = 0;
    let total = 0;
    // The URL may advertise the object size (`clen`); use it to detect a short body instead of
    // finishing the relay and letting the worker save a silently truncated file. Other `len`/
    // `size` query parameters are not size evidence here: a page-owned URL can carry them for
    // unrelated purposes.
    let declared: number | undefined;
    try {
      const relayUrl = new URL(data.url);
      if (relayUrl.searchParams.has("clen")) declared = declaredSize(relayUrl);
    } catch {
      declared = undefined;
    }
    /** Complete size declared by response metadata, used when the URL itself carries no `clen`. */
    let rangeTotal: number | undefined;
    /**
     * Refuse a body that cannot belong at this offset before allocating it: an ignored range
     * (HTTP 200 after the first chunk) or an oversized range would otherwise be read whole into
     * this tab's memory. Returns the length of an acceptable body when the response tells.
     */
    const checkHeaders = (response: Response): number | undefined => {
      const contentRange = response.headers?.get?.("content-range") ?? null;
      const parsedRange = contentRange === null || contentRange.trim() === ""
        ? undefined
        : parseContentRange(contentRange);
      if (contentRange !== null && parsedRange === undefined) {
        throw new Error(`invalid Content-Range "${contentRange}"`);
      }
      if (parsedRange !== undefined && parsedRange.start !== offset) {
        throw new Error(`range response starts at ${parsedRange.start}, expected ${offset}`);
      }
      if (parsedRange !== undefined && parsedRange.end - parsedRange.start + 1 > RANGE_BYTES) {
        throw new Error(`range response is larger than the requested ${RANGE_BYTES} bytes`);
      }
      if (offset > 0 && response.status === 200) {
        throw new Error(`range request at offset ${offset} was answered with HTTP 200 (byte range ignored)`);
      }
      // Reject an oversized body before allocating it when Content-Length is visible: a compliant
      // bounded-range response can never be larger than the requested range.
      const rawContentLength = response.headers?.get?.("content-length");
      const contentLength = rawContentLength === null || rawContentLength === undefined
        ? undefined
        : Number(rawContentLength);
      if (contentLength !== undefined && Number.isFinite(contentLength) && contentLength >= 0) {
        if (offset > 0 && contentLength > RANGE_BYTES) {
          throw new Error(`range response is ${contentLength} bytes for a ${RANGE_BYTES}-byte request`);
        }
        if (parsedRange !== undefined && contentLength !== parsedRange.end - parsedRange.start + 1) {
          throw new Error(`range body is ${contentLength} bytes, Content-Range declares ${parsedRange.end - parsedRange.start + 1}`);
        }
        if (offset === 0 && declared !== undefined && contentLength !== declared) {
          throw new Error(`whole-object response is ${contentLength} bytes, the URL advertises ${declared}`);
        }
      }
      return contentLength;
    };
    /** `value` is the requested part; without it, the body has not been read yet. */
    interface Answer {
      response: Response;
      contentLength?: number;
      value?: Uint8Array;
    }
    const watch = new StallWatch({ onSilence: () => reportWaiting("no_answer") });
    const outage = new Outage(reportWaiting);
    let stalls = 0;
    for (let attempt = 0; attempt < 20000; attempt += 1) {
      const end = offset + RANGE_BYTES - 1;
      const requested = await watch.run<Answer>(stalls, async ({ signal, onBytes }) => {
        let response: Response;
        try {
          response = await fetch(data.url, {
            credentials: "include",
            cache: "no-store",
            // Not followed. Unlike "error" this tells a redirect from a lost connection.
            redirect: "manual",
            headers: { Range: `bytes=${offset}-${end}` },
            signal,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          return err(networkError(SERVER_UNREACHABLE));
        }
        if (response.type === "opaqueredirect") {
          isLost = true;
          throw new Error("the server redirected the request");
        }
        if (response.status >= 500) return err(httpError(response.status, `HTTP ${response.status}`));
        if (!response.ok) return ok({ response });
        const contentLength = checkHeaders(response);
        if (response.status === 200) return ok({ response, contentLength });
        let value: Uint8Array | undefined;
        try {
          value = await readBodyWithin(response, RANGE_BYTES, onBytes);
        } catch (error) {
          if (signal.aborted) throw error;
          return err(readError(String(error)));
        }
        if (value === undefined) throw new Error(`range response is larger than the requested ${RANGE_BYTES} bytes`);
        return ok({ response, contentLength, value });
      });
      if (requested.tag === "Err") {
        // Nothing of this part has been passed on yet, so it can simply be asked for again.
        const { kind, message } = requested.error;
        if (kind === "stalled") {
          stalls += 1;
          reportWaiting("no_answer");
        } else if (offset === 0 && kind !== "read") {
          throw new Error(message);
        } else if (!(await outage.wait(unwanted.signal))) {
          throw new Error(CONNECTION_LOST);
        }
        if (unwanted.signal.aborted) return;
        continue;
      }
      stalls = 0;
      outage.end();
      const { response, contentLength, value } = requested.value;
      // 416 means the previous chunk ended at the object size.
      if (response.status === 416 && offset > 0) break;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (value === undefined) {
        const expected = declared ?? (contentLength !== undefined && contentLength > 0 ? contentLength : undefined);
        const received = await relayWholeBody(response, expected);
        if (received === undefined) return;
        if (contentLength !== undefined && contentLength > 0) rangeTotal = contentLength;
        offset += received;
        total += received;
        if (received === 0) break;
        break;
      }
      if (value.length === 0) break;
      const verdict = checkRangeResponse({
        requestedOffset: offset,
        requestedLength: RANGE_BYTES,
        status: response.status,
        bodyLength: value.length,
        contentRange: response.headers?.get?.("content-range") ?? null,
        ...(declared === undefined ? {} : { declaredTotal: declared }),
      });
      if (verdict.tag === "Err") throw new Error(`range response rejected: ${verdict.reason}`);
      if (verdict.kind === "range" && verdict.total !== undefined) rangeTotal = verdict.total;
      if (verdict.kind === "whole-object" && contentLength !== undefined && contentLength > 0) {
        rangeTotal = contentLength;
      }
      const knownTotal = declared ?? rangeTotal;
      for (let inner = 0; inner < value.length; inner += MESSAGE_CHUNK_BYTES) {
        const slice = value.subarray(inner, Math.min(inner + MESSAGE_CHUNK_BYTES, value.length));
        const sent = await sendRelay({
          msg: {
            name: RELAY_MESSAGES.MediaStreamChunk,
            data: {
              request_id: data.request_id,
              data: bytesToBase64(slice),
              ...(knownTotal === undefined ? {} : { total: knownTotal }),
            },
          },
          channel: Channel.FromInjectedToService,
        });
        if (!sent) return;
      }
      offset += value.length;
      total += value.length;
      // A whole-object response (the server ignored Range) is the complete file.
      if (verdict.kind === "whole-object") break;
      // A short chunk means we reached the end of the object.
      if (value.length < RANGE_BYTES) break;
    }
    const expectedTotal = declared ?? rangeTotal;
    if (expectedTotal !== undefined && total < expectedTotal) {
      throw new Error(`relay ended early: ${total} of ${expectedTotal} bytes`);
    }
    await sendRelay({
      msg: { name: RELAY_MESSAGES.MediaStreamEnd, data: { request_id: data.request_id, total } },
      channel: Channel.FromInjectedToService,
    });
  } catch (error) {
    await sendRelay({
      msg: {
        name: RELAY_MESSAGES.MediaStreamError,
        data: { request_id: data.request_id, error: String(error), ...(isLost ? { lost: true } : {}) },
      },
      channel: Channel.FromInjectedToService,
    });
  }
}

/** Why the page could not deliver something; `lost` when it got no answer it may read. */
type PageFailure = { ok: false; error: string; lost?: true };

/**
 * Fetch like the page's own requests. A public CDN usually answers with
 * `Access-Control-Allow-Origin: *`, which the browser rejects for credentialed requests, so try
 * the page's default (same-origin) credential mode first and fall back to cookies only when the
 * server explicitly asks for authentication.
 *
 * Neither request follows a redirect. To this script a refused one looks like any other failure, so
 * the caller is told that an answer got lost: the service knows what became of the request.
 */
async function fetchPageResource(
  href: string,
  signal: AbortSignal,
  range?: string,
): Promise<{ response: Response } | PageFailure> {
  const attempt = (credentials: RequestCredentials): Promise<Response> =>
    fetch(href, {
      credentials,
      cache: "no-store",
      redirect: "error",
      signal,
      // A simple `bytes=a-b` range is a CORS-safelisted header, so it does not add a preflight.
      ...(range === undefined ? {} : { headers: { Range: range } }),
    });
  let refusal: string | undefined;
  try {
    let response = await attempt("same-origin");
    if (response.status === 401 || response.status === 403) {
      refusal = `HTTP ${response.status}`;
      await response.body?.cancel?.().catch(() => undefined);
      response = await attempt("include");
    }
    return response.ok ? { response } : { ok: false, error: `HTTP ${response.status}` };
  } catch (error) {
    // When only the request with cookies got lost (a wildcard Access-Control-Allow-Origin cannot be
    // used with them), the readable refusal says more than the opaque "Failed to fetch".
    return { ok: false, error: refusal ?? String(error), ...(signal.aborted ? {} : { lost: true }) };
  }
}

/** Fetch a manifest text with the page's own credentials and CORS allowances. */
export async function fetchPlaylistTextInPage(
  href: string,
): Promise<{ ok: true; text: string } | PageFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const fetched = await fetchPageResource(href, controller.signal);
    if (!("response" in fetched)) return fetched;
    const bytes = await fetched.response.arrayBuffer();
    if (bytes.byteLength > 8 * 1024 * 1024) {
      return { ok: false, error: "manifest exceeds size limit" };
    }
    return { ok: true, text: new TextDecoder().decode(bytes) };
  } catch (error) {
    return { ok: false, error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Largest body one page-context segment request may bring into the tab's memory. */
const PAGE_SEGMENT_MAX_BYTES = 16 * 1024 * 1024;

/** Read a body, giving up (and stopping the transfer) as soon as it passes the limit. */
async function readBodyWithin(
  response: Response,
  maxBytes: number,
  onBytes?: (received: number) => void,
): Promise<Uint8Array | undefined> {
  const declared = Number(response.headers?.get?.("content-length") ?? Number.NaN);
  const reader = declared > maxBytes ? undefined : response.body?.getReader?.();
  if (declared > maxBytes) {
    await response.body?.cancel?.().catch(() => undefined);
    return undefined;
  }
  if (reader === undefined) {
    const whole = new Uint8Array(await response.arrayBuffer());
    return whole.byteLength > maxBytes ? undefined : whole;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    total += read.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    onBytes?.(total);
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Fetch a media segment with the page's credentials and CORS allowances. For a byte-range segment
 * the reply holds exactly the requested part, also when the server answers with the whole file.
 */
export async function fetchBytesInPage(
  href: string,
  range?: string,
): Promise<{ ok: true; base64: string } | PageFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const fetched = await fetchPageResource(href, controller.signal, range);
    if (!("response" in fetched)) return fetched;
    const { response } = fetched;
    const body = await readBodyWithin(response, PAGE_SEGMENT_MAX_BYTES);
    if (body === undefined) return { ok: false, error: "segment exceeds size limit" };
    if (range === undefined) return { ok: true, base64: bytesToBase64(body) };
    const part = bytesForRange(range, {
      status: response.status,
      body,
      contentRange: response.headers?.get?.("content-range") ?? null,
    });
    return part.tag === "Err" ? { ok: false, error: part.error } : { ok: true, base64: bytesToBase64(part.value) };
  } catch (error) {
    return { ok: false, error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

interface RuntimeLike {
  /** Extension id; it disappears from an orphaned content-script context after a reload. */
  readonly id?: string;
  sendMessage(message: Envelope): Promise<unknown>;
  onMessage: {
    addListener(
      listener: (
        message: unknown,
        sender?: unknown,
        sendResponse?: (response: unknown) => void,
      ) => boolean | void,
    ): void;
    removeListener(
      listener: (
        message: unknown,
        sender?: unknown,
        sendResponse?: (response: unknown) => void,
      ) => boolean | void,
    ): void;
  };
}

/** Does the extension context that owns this `runtime` object still exist? */
function runtimeContextAlive(runtime: RuntimeLike): boolean {
  try {
    return typeof runtime.id === "string";
  } catch {
    return false;
  }
}

/** Attach the bridge. Returns a disposer. */
export function installContentBridge(
  runtime: RuntimeLike,
  pageUrl: string,
  channel: PageBridge,
): () => void {
  /** Hash → last report time. Re-reporting keeps the service in sync after a worker eviction. */
  const lastSentAt = new Map<string, number>();
  const lastSentVariants = new Map<string, number>();
  const REPORT_REFRESH_MS = 15_000;
  const initialLocationHref = globalThis.location?.href ?? "";
  let seenHref = initialLocationHref;
  let lastFocusedSignature = "";
  /** Guard against the same relay request being delivered twice to this frame. */
  const activeRelayRequests = new Set<string>();
  /** The old content script outlives an extension reload; its runtime calls then throw. */
  let invalidated = false;
  // Consumed by the service worker's healing probe after an extension reload. Liveness covers
  // both an observed failure and an orphaned context that has not attempted a call yet.
  (globalThis as { __mediaDownloaderBridgePing?: () => boolean }).__mediaDownloaderBridgePing = () =>
    !invalidated && runtimeContextAlive(runtime);
  const sendToService = (message: Envelope): void => {
    if (invalidated) return;
    try {
      const result = runtime.sendMessage(message) as unknown;
      if (result !== null && typeof result === "object" && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch(() => {
          invalidated = true;
        });
      }
    } catch {
      invalidated = true;
    }
  };
  /** Page-supplied hints are untrusted input: bound the array, reject malformed entries. */
  const sanitizeHints = (value: unknown): PageMediaHint[] => {
    if (!Array.isArray(value)) return [];
    const hints: PageMediaHint[] = [];
    for (const candidate of value.slice(0, 200)) {
      if (candidate === null || typeof candidate !== "object") continue;
      const hint = candidate as Record<string, unknown>;
      if (typeof hint.url !== "string" || hint.url.length === 0 || hint.url.length > MAX_CAPTURED_URL_LENGTH) continue;
      const kind = hint.kind === "hls" || hint.kind === "dash" || hint.kind === "file" ? hint.kind : "file";
      const source = typeof hint.source === "string" ? hint.source : "player-response";
      const rawVariants = Array.isArray(hint.variants) ? hint.variants.slice(0, 40) : [];
      const variants: HintVariant[] = [];
      for (const candidate of rawVariants) {
        if (candidate === null || typeof candidate !== "object") continue;
        const variant = candidate as Record<string, unknown>;
        if (typeof variant.url !== "string" || variant.url.length === 0 || variant.url.length > MAX_CAPTURED_URL_LENGTH) continue;
        const number = (value: unknown): number | undefined =>
          typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
        variants.push({
          url: variant.url,
          ...(typeof variant.audio_url === "string" && variant.audio_url.length > 0 && variant.audio_url.length <= MAX_CAPTURED_URL_LENGTH
            ? { audio_url: variant.audio_url }
            : {}),
          ...(typeof variant.mime === "string" ? { mime: variant.mime.slice(0, 64) } : {}),
          ...(variant.demuxer === "mp4" || variant.demuxer === "webm" ? { demuxer: variant.demuxer } : {}),
          ...(typeof variant.itag === "number" ? { itag: variant.itag } : {}),
          ...(number(variant.width) !== undefined ? { width: number(variant.width) } : {}),
          ...(number(variant.height) !== undefined ? { height: number(variant.height) } : {}),
          ...(number(variant.bitrate) !== undefined ? { bitrate: number(variant.bitrate) } : {}),
          ...(number(variant.size) !== undefined ? { size: number(variant.size) } : {}),
        });
      }
      hints.push({
        url: hint.url,
        ...(variants.length > 0 ? { variants } : {}),
        ...(typeof hint.audio_url === "string" && hint.audio_url.length > 0 && hint.audio_url.length <= MAX_CAPTURED_URL_LENGTH
          ? { audio_url: hint.audio_url }
          : {}),
        ...(typeof hint.thumbnail === "string" && hint.thumbnail.length <= 2048
          ? { thumbnail: hint.thumbnail }
          : {}),
        ...(typeof hint.preview === "string" && hint.preview.length <= MAX_CAPTURED_URL_LENGTH
          ? { preview: hint.preview }
          : {}),
        ...(hint.focused === true ? { focused: true } : {}),
        kind,
        source: source as PageMediaHint["source"],
        ...(typeof hint.durationSeconds === "number" && Number.isFinite(hint.durationSeconds)
          ? { durationSeconds: hint.durationSeconds }
          : {}),
        ...(typeof hint.title === "string" ? { title: hint.title.slice(0, 300) } : {}),
        ...(typeof hint.identity === "string" ? { identity: hint.identity.slice(0, 200) } : {}),
        ...(hint.allow_segment === true ? { allow_segment: true } : {}),
        ...(typeof hint.hls_url === "string" && hint.hls_url.length > 0 && hint.hls_url.length <= MAX_CAPTURED_URL_LENGTH ? { hls_url: hint.hls_url } : {}),
        ...(typeof hint.rendered_width === "number" && Number.isFinite(hint.rendered_width) && hint.rendered_width > 0
          ? { rendered_width: hint.rendered_width }
          : {}),
        ...(typeof hint.rendered_height === "number" && Number.isFinite(hint.rendered_height) && hint.rendered_height > 0
          ? { rendered_height: hint.rendered_height }
          : {}),
        ...(typeof hint.estimated_bitrate === "number" && Number.isFinite(hint.estimated_bitrate) && hint.estimated_bitrate > 0
          ? { estimated_bitrate: hint.estimated_bitrate }
          : {}),
        ...(typeof hint.referer === "string" && hint.referer.length <= MAX_CAPTURED_URL_LENGTH
          ? { referer: hint.referer }
          : {}),
      });
    }
    return hints;
  };

  const onPageMessage = (event: { data: unknown }): void => {
    const envelope = event.data as { msg?: { name?: string; data?: unknown }; channel?: number };
    if (envelope?.channel !== Channel.FromUntrustedInjectedToTrusted) return;
    if (envelope.msg?.name !== PAGE_ON_MEDIA_HINTS) return;
    // The service clears a tab's media on navigation; re-arm playback of the same URL after it.
    const liveHref = globalThis.location?.href ?? "";
    const currentHref = liveHref !== initialLocationHref && liveHref !== "" ? liveHref : pageUrl;
    if (currentHref !== seenHref) {
      seenHref = currentHref;
      lastSentAt.clear();
      lastSentVariants.clear();
    }
    if (envelope.msg.data === null || typeof envelope.msg.data !== "object") return;
    const data = envelope.msg.data as {
      hints?: PageMediaHint[];
      referer?: string;
      title?: string;
      focus_active?: boolean;
      focused_urls?: unknown;
    };
    // A response produced for the previous page must not leak into the new SPA page. Malformed
    // or oversized referers are just untrusted page input; the field-level sanitizer handles them.
    if (
      typeof data.referer === "string" &&
      data.referer.length <= MAX_CAPTURED_URL_LENGTH &&
      data.referer !== currentHref
    ) {
      try {
        const refererUrl = new URL(data.referer);
        if (refererUrl.protocol === "http:" || refererUrl.protocol === "https:") return;
      } catch {
        // Ignore malformed referers here; they are dropped by the field sanitizer below.
      }
    }
    const focusedUrls = Array.isArray(data.focused_urls)
      ? data.focused_urls
          .filter((value): value is string => typeof value === "string" && value.length <= MAX_CAPTURED_URL_LENGTH)
          .slice(0, 20)
      : [];
    if (data.focus_active === true && focusedUrls.length > 0) {
      const signature = focusedUrls.join("\n");
      if (signature !== lastFocusedSignature) {
        lastFocusedSignature = signature;
        sendToService({
          msg: { name: REBUILD_MESSAGES.MediaFocus, data: { urls: focusedUrls } },
          channel: Channel.FromContentToService,
        });
      }
    }
    const allHints = sanitizeHints(data.hints);
    const focusedHints = allHints.filter((hint) => hint.focused === true);
    const hintsToMap = data.focus_active === true && focusedHints.length > 0 ? focusedHints : allHints;
    // The page also controls the envelope-level title/referer fallbacks. Bound them like the
    // per-hint fields: everything arriving on the page bridge is untrusted input.
    const pageTitle = typeof data.title === "string" && data.title.length > 0 ? data.title.slice(0, 300) : undefined;
    const pageReferer =
      typeof data.referer === "string" && data.referer.length > 0 && data.referer.length <= MAX_CAPTURED_URL_LENGTH
        ? data.referer
        : undefined;
    for (const hint of hintsToMap) {
      const item = itemFromHint(
        {
          ...hint,
          ...(hint.referer === undefined && pageReferer !== undefined ? { referer: pageReferer } : {}),
          ...(hint.title === undefined && pageTitle !== undefined ? { title: pageTitle } : {}),
        },
        currentHref,
      );
      if (!item) continue;
      const now = Date.now();
      const lastSent = lastSentAt.get(item.hash);
      const variantCount = item.playlist?.length ?? 0;
      const richer = variantCount > (lastSentVariants.get(item.hash) ?? 0);
      // Let a richer adapter answer replace a one-URL row immediately; otherwise keep the poll
      // deduplicated. Multi-quality items must not bypass dedupe on every 2s refresh.
      if (lastSent !== undefined && now - lastSent < REPORT_REFRESH_MS && !richer) continue;
      lastSentAt.set(item.hash, now);
      lastSentVariants.set(item.hash, variantCount);
      if (lastSentAt.size > 1000) {
        lastSentAt.clear();
        lastSentVariants.clear();
      }
      sendToService({
        msg: { name: MSG.injectedToService.OnMedia, data: { media: encode(item), tab_id: null } },
        channel: Channel.FromInjectedToService,
      });
    }
  };

  const onServiceMessage = (
    message: unknown,
    _sender?: unknown,
    sendResponse?: (response: unknown) => void,
  ): boolean | void => {
    const envelope = message as Envelope;
    if (envelope?.channel !== Channel.FromServiceToInjected) return;
    if (envelope.msg?.name === RELAY_MESSAGES.MediaPlaylistRequest) {
      const data = envelope.msg.data as { url?: unknown };
      if (typeof data?.url !== "string" || sendResponse === undefined) return;
      void fetchPlaylistTextInPage(data.url).then((result) => sendResponse(result));
      return true;
    }
    if (envelope.msg?.name === RELAY_MESSAGES.MediaBytesRequest) {
      const data = envelope.msg.data as { url?: unknown; range?: unknown };
      if (typeof data?.url !== "string" || sendResponse === undefined) return;
      const range = typeof data.range === "string" ? data.range : undefined;
      void fetchBytesInPage(data.url, range).then((result) => sendResponse(result));
      return true;
    }
    if (envelope.msg?.name === RELAY_MESSAGES.MediaStreamRequest) {
      const data = envelope.msg.data as { request_id?: unknown; url?: unknown };
      if (typeof data?.request_id !== "string" || typeof data?.url !== "string") return;
      const requestId = data.request_id;
      const url = data.url;
      if (activeRelayRequests.has(requestId)) return;
      activeRelayRequests.add(requestId);
      void handleMediaStreamRequest(runtime, {
        request_id: requestId,
        url,
      }).finally(() => {
        activeRelayRequests.delete(requestId);
        sendResponse?.({ done: true });
      });
      // As long as this question stays open, the browser tells the service when the page goes away.
      return true;
    }
    // Forward service→injected traffic to the page world over the trusted→untrusted channel.
    channel.postMessage({ msg: envelope.msg, channel: Channel.FromTrustedInjectedToUntrusted });
  };

  channel.addEventListener("message", onPageMessage);
  runtime.onMessage.addListener(onServiceMessage);

  const request = (): void => {
    if (invalidated) return;
    channel.postMessage({
      msg: { name: PAGE_REQUEST_MEDIA_HINTS, data: null },
      channel: Channel.FromTrustedInjectedToUntrusted,
    });
  };
  /**
   * Tell the service that the tab shows another page now. The browser reports a new page and a new
   * address of the same page alike, but only in the first case what was found so far is history.
   */
  const announcePage = (): void => {
    if (globalThis.top !== globalThis.self) return;
    lastSentAt.clear();
    lastSentVariants.clear();
    sendToService({
      msg: { name: REBUILD_MESSAGES.PageOpened, data: { at: Date.now() } },
      channel: Channel.FromInjectedToService,
    });
  };
  const page = globalThis.document as (Document & { prerendering?: boolean }) | undefined;
  /** The browser took this page out of its memory again, with everything that was running in it. */
  const onPageShow = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted) return;
    announcePage();
    request();
  };
  // A page is loading when this script starts with it, and not when the script is put there later.
  if (page?.prerendering === true) page.addEventListener("prerenderingchange", announcePage, { once: true });
  else if (page?.readyState === "loading") announcePage();
  globalThis.addEventListener?.("pageshow", onPageShow);
  // The page hook is injected at document_start, so player data may appear later: poll for a
  // while, and re-ask whenever an SPA navigation changes the URL (YouTube/Instagram are SPAs).
  let lastHref = globalThis.location.href;
  let fastAttempts = 0;
  const fastTimer = setInterval(() => {
    fastAttempts += 1;
    if (fastAttempts > 20) {
      clearInterval(fastTimer);
      return;
    }
    request();
  }, 1500);
  // Long-lived slow refresh: after a service-worker eviction the page must not need a reload.
  const slowTimer = setInterval(() => {
    if (globalThis.document?.visibilityState === "visible") request();
  }, 10_000);
  let requestSoonTimer: ReturnType<typeof setTimeout> | undefined;
  const requestSoon = (): void => {
    if (requestSoonTimer !== undefined) return;
    requestSoonTimer = setTimeout(() => {
      requestSoonTimer = undefined;
      request();
    }, 400);
  };
  const navigationTimer = setInterval(() => {
    const href = globalThis.location.href;
    if (href === lastHref) return;
    lastHref = href;
    request();
  }, 1000);
  request();
  globalThis.document?.addEventListener("DOMContentLoaded", request, { once: true });
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (globalThis.document.visibilityState === "visible") request();
  });
  // Playback/focus is the strongest "user is back" signal (alt-tab + replay).
  globalThis.document?.addEventListener("play", requestSoon, true);
  globalThis.document?.addEventListener("playing", requestSoon, true);
  globalThis.document?.addEventListener("focusin", requestSoon, true);
  globalThis.addEventListener?.("focus", requestSoon);

  return () => {
    clearInterval(fastTimer);
    clearInterval(navigationTimer);
    clearInterval(slowTimer);
    if (requestSoonTimer !== undefined) clearTimeout(requestSoonTimer);
    globalThis.removeEventListener?.("pageshow", onPageShow);
    channel.removeEventListener("message", onPageMessage);
    runtime.onMessage.removeListener(onServiceMessage);
  };
}

/** Real boot: resolve the extension runtime and connect to the page hook. */
export function bootContentScript(): () => void {
  const scope = globalThis as {
    chrome?: { runtime: RuntimeLike };
    __mediaDownloaderContentBridgeInstalled?: boolean;
    __mediaDownloaderBridgePing?: () => boolean;
  };
  /**
   * Programmatic healing may re-run this file. A LIVE bridge wins; a dead one must not block the
   * new copy. The guard survives in the isolated world after an extension reload, while the old
   * bridge can never reach the replacement context again, so treating the guard alone as "already
   * installed" would leave the tab without a working bridge until the page is reloaded.
   */
  const existingBridgeAlive = (): boolean => {
    if (scope.__mediaDownloaderContentBridgeInstalled !== true) return false;
    try {
      return scope.__mediaDownloaderBridgePing?.() === true;
    } catch {
      return false;
    }
  };
  if (existingBridgeAlive()) return () => undefined;
  const chromeApi = scope.chrome;
  if (!chromeApi?.runtime) return () => undefined;
  scope.__mediaDownloaderContentBridgeInstalled = true;
  return installContentBridge(chromeApi.runtime, globalThis.location.href, offerPageBridge(globalThis.document));
}

// Auto-boot when injected as a content script. Guarded so unit tests can import the module.
interface ContentRuntime {
  sendMessage?: unknown;
  getURL?: (path: string) => string;
}
const autoRuntime = (globalThis as { chrome?: { runtime?: ContentRuntime } }).chrome?.runtime;

if (autoRuntime && typeof autoRuntime.sendMessage === "function") {
  try {
    // page-hook.js is declared as a MAIN-world content script in the manifest; injecting a
    // second copy via a chrome-extension:// script tag is redundant and can be blocked as a
    // cross-origin resource attempt on sites with strict CSP (e.g. Brave on YouTube).
    bootContentScript();
    console.info("[media-downloader] content bridge active", globalThis.location.href);
  } catch (error) {
    console.error("[media-downloader] content bridge failed", error);
  }
}
