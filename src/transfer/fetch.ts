/**
 * HTTP primitives and request-header/DNR modelling for the transfer layer.
 *
 * Evidence: `analysis/evidence/04-download-transfer.md`
 *  - E12 — fetch wrapper `ne` + body/read timeouts (`vr = 3e4`): status 400..599 →
 *    `{e4XX_5XX_failure, status}`; other non-ok → `Unkown failure - status <n>`; missing body →
 *    `No body`. download_worker pretty lines 3930-3968.
 *  - E11/E19 — retry classification lives in `retry.ts`; this module only performs one attempt.
 *  - E28/§3.7 — DNR header model: `Bm` = safe headers kept for the native request
 *    (`Sec-*` / `Cookie` / `Date` / `Origin` / `Referer`); `Hm` = headers stripped before building
 *    jsfetch rules; rule shape `{id, priority:1,
 *    action:{type:"modifyHeaders",requestHeaders:[…]},
 *    condition:{urlFilter:<dir>* resourceTypes:["xmlhttprequest"]}}`;
 *    `Tv = 750` max rules for one download; service pretty lines 8709-8882.
 *  - E14 — default segment concurrency 4.
 */
import { err, ok, type Result } from "../core/option.js";
import {
  BODY_READ_TIMEOUT_MS,
  httpError,
  abortedError,
  networkError,
  otherError,
  readError,
  refusedError,
  RefusedAddressError,
  timeoutError,
  tooLargeError,
  type RetryError,
} from "./retry.js";

// ---------------------------------------------------------------------------
// Header sets (original `Bm` and `Hm`)
// ---------------------------------------------------------------------------

/** Headers kept for the worker's own (native) request. Original `Bm` (E28, lines 8710). */
export const SAFE_HEADERS: readonly RegExp[] = [
  /^Sec-/i,
  /^Cookie$/i,
  /^Date$/i,
  /^Origin$/i,
  /^Referer$/i,
];

/** Headers stripped before jsfetch/DNR handling. Original `Hm` (E28, lines 8711-8731). */
export const FORBIDDEN_HEADERS: readonly RegExp[] = [
  /Range/i,
  /^Proxy-/i,
  /^User-Agent$/i,
  /^Accept-Charset$/i,
  /^Accept-Encoding$/i,
  /^Access-Control-Request-Headers$/i,
  /^Access-Control-Request-Method$/i,
  /^Connection$/i,
  /^Content-Length$/i,
  /^DNT$/i,
  /^Expect$/i,
  /^Keep-Alive$/i,
  /^Permissions-Policy$/i,
  /^TE$/i,
  /^Trailer$/i,
  /^Transfer-Encoding$/i,
  /^Upgrade$/i,
  /^Via$/i,
  /^Host/i,
];

const matchesAny = (name: string, patterns: readonly RegExp[]): boolean =>
  patterns.some((pattern) => pattern.test(name));

/** True when `name` is in the safe set kept for native requests (original `Bm`). */
export function isSafeHeader(name: string): boolean {
  return matchesAny(name, SAFE_HEADERS);
}

/** True when `name` must be stripped before the jsfetch path (original `Hm`). */
export function isForbiddenHeader(name: string): boolean {
  return matchesAny(name, FORBIDDEN_HEADERS);
}

/**
 * Request headers that carry credentials or signed material.
 *
 * Used wherever header values outlive a live transfer (for example when a session snapshot is
 * persisted): those values are never copied to storage. Deliberately broader than the standard
 * `Cookie`/`Authorization` pair, because sites commonly authenticate with custom headers such as
 * `X-Api-Key`, `X-Access-Token`, `X-Csrf-Token` or signed `X-Amz-*` values.
 */
const CREDENTIAL_HEADER =
  /^(?:cookie|set-cookie|authorization|proxy-authorization)$|(?:^|[-_])(?:auth|authentication|credential|password|passwd|secret|signature|session|csrf|xsrf|token|api[-_]?key)(?:$|[-_])/iu;

/** True when a header value is a credential and must not be persisted. */
export function isCredentialHeader(name: string): boolean {
  return CREDENTIAL_HEADER.test(name);
}

/** RFC 7230 token characters only; anything else is not a header name. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;

/**
 * Sanitise headers captured from the network before they are replayed through DNR.
 *
 * Review 1.2 (header injection) is only partially applicable because Chrome already strips
 * CRLF from captured header values, but replay crosses a trust boundary, so we re-validate:
 * token-only names, no control characters, bounded value length, and the proven safe allowlist
 * (Sec-*, Cookie, Date, Origin, Referer).
 */
export function sanitizeReplayHeaders(source: HeaderSource, maxValueLength = 4096): Headers {
  const sanitized = new Headers();
  for (const [name, value] of toHeaderEntries(source)) {
    if (!HEADER_NAME_PATTERN.test(name)) continue;
    if (value.length > maxValueLength) continue;
    if (HEADER_VALUE_FORBIDDEN.test(value)) continue;
    if (!isSafeHeader(name)) continue;
    sanitized.set(name, value);
  }
  return sanitized;
}

export type HeaderSource =
  | Headers
  | ReadonlyArray<readonly [string, string]>
  | Record<string, string>;

function toHeaderEntries(source: HeaderSource): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (typeof Headers !== "undefined" && source instanceof Headers) {
    source.forEach((value, name) => entries.push([name, value]));
    return entries;
  }
  if (Array.isArray(source))
    return source.map(([name, value]) => [name, value]);
  for (const [name, value] of Object.entries(source as Record<string, string>))
    entries.push([name, value]);
  return entries;
}

function pick(
  source: HeaderSource,
  predicate: (name: string) => boolean,
): Headers {
  const headers = new Headers();
  for (const [name, value] of toHeaderEntries(source))
    if (predicate(name)) headers.set(name, value);
  return headers;
}

/**
 * Native-request header set: only the safe headers survive (original `Wm`, E28 lines 8848-8856).
 * Used for the worker's own `fetch` where the browser forbids setting most headers.
 */
export function headersForNativeRequest(source: HeaderSource): Headers {
  return pick(source, isSafeHeader);
}

/**
 * jsfetch header set: forbidden headers are dropped (original `Km`, E28 lines 8857-8866).
 * The rest are re-attached by DNR session rules, because libav's fetch runs inside WASM.
 */
export function headersForJsFetch(source: HeaderSource): Headers {
  return pick(source, (name) => !isForbiddenHeader(name));
}

/**
 * Headers that may be shipped inside the plan to the download worker at all
 * (original `Zs`, E28 lines 8867-8882): both the forbidden and the safe-only header sets are
 * removed from the plan copy, since those are handled by DNR / the native request respectively.
 */
export function headersForPlan(source: HeaderSource): Headers {
  return pick(
    source,
    (name) => !isForbiddenHeader(name) && !isSafeHeader(name),
  );
}

/**
 * Scope credential-bearing headers by origin: same-origin requests get the captured headers,
 * cross-origin requests get an empty set.
 *
 * Rationale: captured headers are credentials for the origin they were observed on. Cross-origin
 * segment URLs (legitimate CDN pattern) must not carry those credentials. Signed CDN tokens live
 * in query params, not custom headers, so empty headers preserve functionality.
 */
export function scopedHeadersFor(segmentUrl: string, captureOrigin: string, headers: Headers): Headers {
  const segmentOrigin = new URL(segmentUrl).origin;
  return segmentOrigin === captureOrigin ? headers : new Headers();
}

// ---------------------------------------------------------------------------
// declarativeNetRequest session-rule model
// ---------------------------------------------------------------------------

/**
 * The shipped build capped header rules per download (`Tv = 750`, E28) and chunked
 * `updateSessionRules` calls. The rebuild replays one exact-URL rule per download and removes it
 * after saving (see `header-replay.ts`), so the per-download chunking machinery has no caller and
 * was removed with this comment as the evidence pointer.
 */

/** Resource type used by every recovered rule (`resourceTypes:["xmlhttprequest"]`). */
export const DNR_RESOURCE_TYPES = ["xmlhttprequest"] as const;

export interface DnrRequestHeader {
  operation: "set";
  header: string;
  value: string;
}

/** `chrome.tabs.TAB_ID_NONE`: matches only requests that do not come from a tab. */
export const NO_TAB_ID = -1;

/**
 * Which requests a replay rule may touch.
 *
 * Session rules apply to the whole browser unless they are narrowed. An unscoped rule rewrote the
 * Origin/Referer/Sec-Fetch-Site of every site's fetches to the media host while a download ran, so
 * a hostile page's cross-site request looked like the media site's own. Downloads are fetched by
 * the offscreen worker or the service worker, which have no tab, so every rule is limited to
 * those requests - and to this extension's own ones when its id is known, because a website's
 * service worker has no tab either.
 */
export interface DnrRequestScope {
  tabIds: [typeof NO_TAB_ID];
  initiatorDomains?: [string];
}

export interface DnrRule {
  id: number;
  priority: 1;
  action: { type: "modifyHeaders"; requestHeaders: DnrRequestHeader[] };
  condition: (
    | { urlFilter: string; resourceTypes: ["xmlhttprequest"] }
    | { regexFilter: string; resourceTypes: ["xmlhttprequest"] }
  ) &
    DnrRequestScope;
}

export interface BuildDnrRuleInput {
  id: number;
  /** Request directory/prefix. A trailing `*` is appended unless already present. */
  dir?: string;
  /**
   * Preferred: exact request URL, escaped into a DNR regexFilter (no wildcard injection). Matches
   * with any fragment, because that is where a request of ours carries its mark.
   */
  exactUrl?: string;
  /** Origin-wide scope for one media host, e.g. every manifest and segment on that host. */
  origin?: string;
  /** Host of the only initiator the rule may match (`chrome.runtime.id` for our own requests). */
  initiatorDomain?: string;
  headers: HeaderSource;
}

export interface CorsResponseRule {
  id: number;
  priority: 1;
  action: {
    type: "modifyHeaders";
    responseHeaders: Array<{ operation: "set"; header: string; value: string }>;
  };
  condition: { regexFilter: string; resourceTypes: ["xmlhttprequest"]; tabIds: [number] };
}

/**
 * Let the originating page read one otherwise-CORS-opaque response.
 *
 * The page fetch is the last resort for hosts that reject the worker request, but public CDNs often
 * answer with `Access-Control-Allow-Origin: *`, which a credentialed fetch cannot use. The page is
 * already allowed to fetch the URL with its own cookies; only the browser's read-back check needs
 * the exact origin and credentials allowance. Scope the change to one URL in one tab so it cannot
 * affect any other response, including the same URL requested by another site.
 */
export function buildCorsResponseRule(input: {
  id: number;
  exactUrl: string;
  origin: string;
  /** The tab whose page performs the fallback request. */
  tabId: number;
}): CorsResponseRule {
  return {
    id: input.id,
    priority: 1,
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { operation: "set", header: "access-control-allow-origin", value: input.origin },
        { operation: "set", header: "access-control-allow-credentials", value: "true" },
        // Without this the page cannot check that a byte-range reply is the part it asked for.
        { operation: "set", header: "access-control-expose-headers", value: "content-range, content-length" },
      ],
    },
    condition: {
      regexFilter: `^${escapeDnrRegex(input.exactUrl)}$`,
      resourceTypes: ["xmlhttprequest"],
      tabIds: [input.tabId],
    },
  };
}

/**
 * DNR urlFilter for a media URL: anchored at the start so a URL embedded in another query
 * cannot match, and (when `dir` ends with `?`) restricted to the exact path + query boundary.
 * The original used `dir + "*"`; we additionally anchor because the captured headers are
 * credentials (adversarial review round 2, "DNR scoping is not exact").
 */
export function urlFilterFor(dir: string): string {
  if (dir.endsWith("*")) return dir;
  return dir.startsWith("http") ? `|${dir}*` : `${dir}*`;
}

/** Escape an exact URL for use as a DNR regexFilter (RE2 syntax). */
export function escapeDnrRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/**
 * Exact `updateSessionRules` rule shape (original `ao`, E28 lines 8811-8839).
 * Header order follows `Headers` iteration order, which the original also relied on.
 * Callers replaying credentials should pass `exactUrl` so the URL is matched literally instead of
 * interpolating page-controlled path/query characters into a DNR wildcard filter.
 */
export function buildDnrRule(input: BuildDnrRuleInput): DnrRule {
  const requestHeaders: DnrRequestHeader[] = [];
  for (const [header, value] of toHeaderEntries(input.headers)) {
    requestHeaders.push({ operation: "set", header, value });
  }
  const resourceTypes = ["xmlhttprequest"] as ["xmlhttprequest"];
  const scope: DnrRequestScope = {
    tabIds: [NO_TAB_ID],
    ...(input.initiatorDomain === undefined ? {} : { initiatorDomains: [input.initiatorDomain] }),
  };
  const condition: DnrRule["condition"] =
    input.exactUrl !== undefined
      ? { regexFilter: `^${escapeDnrRegex(input.exactUrl)}(?:#|$)`, resourceTypes, ...scope }
      : input.origin !== undefined
        ? { regexFilter: `^${escapeDnrRegex(input.origin)}(?:/|$)`, resourceTypes, ...scope }
        : { urlFilter: urlFilterFor(input.dir ?? ""), resourceTypes, ...scope };
  return {
    id: input.id,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders },
    condition,
  };
}

// ---------------------------------------------------------------------------
// One fetch attempt + timed body read
// ---------------------------------------------------------------------------

export interface ByteStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): Promise<void>;
}

export interface FetchResponseLike {
  status: number;
  ok: boolean;
  headers?: { get(name: string): string | null };
  body: { getReader(): ByteStreamReader } | null;
  /** Final URL after redirects, when the fetch surface reports it (browser `Response.url`). */
  url?: string;
}

export interface FetchInitLike {
  headers?: Headers;
  signal?: AbortSignal;
  cache?: RequestCache;
  /** Cookie mode; extension hosts rely on cookie-backed sessions for protected media. */
  credentials?: RequestCredentials;
  /** Redirect handling; automatic callers pass `"error"` so a request cannot leave the gated URL. */
  redirect?: RequestRedirect;
  /** Value for the `Range` request header, e.g. `bytes=0-1023` (E16, `Ft`). */
  range?: string;
  /** Identifies this one request in web request events (see request-mark.ts). */
  mark?: string;
}

export type FetchLike = (
  url: string,
  init?: FetchInitLike,
) => Promise<FetchResponseLike>;

export interface FetchBytesResult {
  bytes: Uint8Array;
  status: number;
  /** Response headers when the fetch surface exposes them (range integrity checks read these). */
  headers?: { get(name: string): string | null };
  /** Final URL after redirects when the fetch surface reports it. */
  finalUrl?: string;
  /** Full size the server declared, also when only the start of the body was read. */
  totalBytes?: number;
  /** The body was cut off at `stopAfterBytes`. */
  truncated?: boolean;
}

function responseTotalBytes(response: FetchResponseLike): number | undefined {
  const contentRange = response.headers?.get("content-range");
  const rawSize = contentRange === undefined || contentRange === null
    ? response.headers?.get("content-length")
    : /\/(\d+)\s*$/u.exec(contentRange)?.[1];
  if (rawSize === undefined || rawSize === null) return undefined;
  const size = Number(rawSize);
  return Number.isSafeInteger(size) && size > 0 ? size : undefined;
}

export interface FetchBytesOptions {
  /**
   * Longest wait for the response, and then for each part of its body; defaults to
   * `BODY_READ_TIMEOUT_MS` (30 s, E12). `Infinity` for a request that a `StallWatch` looks after.
   */
  timeoutMs?: number;
  /** Abort once the body exceeds this many bytes (defends against hostile manifests). */
  maxBytes?: number;
  /** Succeed with just the start of the body once this many bytes arrived, and stop the transfer. */
  stopAfterBytes?: number;
  /** Cancels the fetch and the body read. Combined with `init.signal` when both are present. */
  signal?: AbortSignal;
  /** Redirect handling; automatic callers pass `"error"` so a request cannot leave the gated URL. */
  redirect?: RequestRedirect;
  /** Look at a successful response before its body is read; an error rejects it. */
  onResponse?: (response: FetchResponseLike) => RetryError | undefined;
  /** Write chunks to a consumer instead of retaining and concatenating the complete body. */
  onChunk?: (chunk: Uint8Array) => void | Promise<void>;
  /** Full response size from Content-Range or Content-Length, before body streaming begins. */
  onTotalSize?: (totalBytes: number) => void;
  /** Bytes accepted from the response body, reported after each chunk is read. */
  onBytes?: (fetchedBytes: number, totalBytes?: number) => void;
}

/** A controller that is also aborted by its parents, plus the cleanup that detaches it from them. */
export interface LinkedController {
  controller: AbortController;
  dispose(): void;
}

/**
 * Give one request its own controller, without relying on `AbortSignal.any` (Node/browser parity).
 *
 * The parent signals usually outlive the request (a download-level signal outlives its segments),
 * so the listeners are released by `dispose()` when the request settles; otherwise they would
 * accumulate for the whole download.
 */
export function linkedController(...signals: ReadonlyArray<AbortSignal | undefined>): LinkedController {
  const controller = new AbortController();
  const parents = [...new Set(signals)].filter((signal) => signal !== undefined);
  const abort = (): void => controller.abort();
  if (parents.some((parent) => parent.aborted)) abort();
  else for (const parent of parents) parent.addEventListener("abort", abort, { once: true });
  return {
    controller,
    dispose: () => {
      for (const parent of parents) parent.removeEventListener("abort", abort);
    },
  };
}

const TIMED_OUT = Symbol("timed-out");

/** Resolve with the promise's value, or `TIMED_OUT` when the deadline hits first. */
async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof TIMED_OUT> {
  if (timeoutMs === Number.POSITIVE_INFINITY) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";

/** Stop a response whose body is of no use; unread, it would keep its connection busy. */
function discard(response: FetchResponseLike): void {
  void response.body?.getReader().cancel?.().catch(() => undefined);
}

/**
 * One HTTP attempt: fetch + read the whole body into memory with a deadline.
 */
export async function fetchBytes(
  fetchImpl: FetchLike,
  url: string,
  init: FetchInitLike = {},
  options: FetchBytesOptions = {},
): Promise<Result<FetchBytesResult, RetryError>> {
  const request = linkedController(init.signal, options.signal);
  try {
    return await fetchBytesAttempt(fetchImpl, url, init, options, request.controller);
  } finally {
    request.dispose();
  }
}

async function fetchBytesAttempt(
  fetchImpl: FetchLike,
  url: string,
  init: FetchInitLike,
  options: FetchBytesOptions,
  controller: AbortController,
): Promise<Result<FetchBytesResult, RetryError>> {
  const { signal } = controller;
  if (signal.aborted) return err(abortedError());

  let headers = init.headers;
  if (init.range !== undefined) {
    headers = new Headers(init.headers);
    headers.set("Range", init.range);
  }
  const requestInit: FetchInitLike = { signal };
  if (headers !== undefined) requestInit.headers = headers;
  if (init.cache !== undefined) requestInit.cache = init.cache;
  if (init.credentials !== undefined) requestInit.credentials = init.credentials;
  const redirect = init.redirect ?? options.redirect;
  if (redirect !== undefined) requestInit.redirect = redirect;

  const timeoutMs = options.timeoutMs ?? BODY_READ_TIMEOUT_MS;
  let response: FetchResponseLike;
  try {
    const answer = await withDeadline(fetchImpl(url, requestInit), timeoutMs);
    if (answer === TIMED_OUT) {
      controller.abort();
      return err(timeoutError("No response"));
    }
    response = answer;
  } catch (error) {
    if (isAbortError(error)) return err(abortedError());
    if (error instanceof RefusedAddressError) return err(refusedError(error.message));
    return err(
      networkError(error instanceof Error ? error.message : String(error)),
    );
  }

  if (response.status >= 400 && response.status <= 599) {
    discard(response);
    const retryAfter = response.headers?.get?.("retry-after") ?? null;
    return err(httpError(response.status, undefined, parseRetryAfterMs(retryAfter)));
  }
  if (!response.ok) {
    discard(response);
    return err(otherError(`Unkown failure - status ${response.status}`));
  }
  if (response.body === null) return err(otherError("No body"));
  const objection = options.onResponse?.(response);
  if (objection !== undefined) {
    discard(response);
    return err(objection);
  }

  const totalBytes = responseTotalBytes(response);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  let truncated = false;
  // Every early exit - abort, read timeout, byte cap, a failing chunk consumer or size callback,
  // a failed read - releases the response body here. Otherwise the error path leaves the stream
  // (and the network request behind it) live after the transfer already stopped using it.
  const release = async (): Promise<void> => {
    await reader.cancel?.().catch(() => undefined);
  };

  try {
    if (totalBytes !== undefined) options.onTotalSize?.(totalBytes);
    for (;;) {
      if (signal.aborted) return err(abortedError());
      let read: { done: boolean; value?: Uint8Array } | typeof TIMED_OUT;
      try {
        read = await withDeadline(reader.read(), timeoutMs);
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return err(abortedError());
        return err(readError(error instanceof Error ? error.message : String(error)));
      }
      if (read === TIMED_OUT) return err(timeoutError("Timeout"));
      if (read.done) break;
      const value = read.value;
      if (value !== undefined) {
        total += value.length;
        if (options.maxBytes !== undefined && total > options.maxBytes) {
          return err(tooLargeError(`Response exceeds ${options.maxBytes} bytes`));
        }
        if (options.onChunk !== undefined) await options.onChunk(value);
        else chunks.push(value);
        options.onBytes?.(total, totalBytes);
        if (options.stopAfterBytes !== undefined && total >= options.stopAfterBytes) {
          truncated = true;
          break;
        }
      }
    }
    completed = !truncated;
  } finally {
    if (!completed) await release();
  }

  return ok({
    bytes: options.onChunk === undefined ? concatenateBytes(chunks, total) : new Uint8Array(),
    status: response.status,
    ...(response.headers === undefined ? {} : { headers: response.headers }),
    ...(typeof response.url === "string" && response.url !== "" ? { finalUrl: response.url } : {}),
    ...(totalBytes === undefined ? {} : { totalBytes }),
    ...(truncated ? { truncated } : {}),
  });
}

/** Copy chunks into one buffer. Duplicated locally to keep `fetch.ts` independent of `assemble.ts`. */
function concatenateBytes(
  chunks: readonly Uint8Array[],
  total: number,
): Uint8Array {
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** Parse `Retry-After` as delta-seconds or an HTTP date; ignore implausible values. */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 && seconds <= 3600
      ? seconds * 1000
      : undefined;
  }
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date)) return undefined;
  const delay = date - now;
  return delay > 0 && delay <= 3_600_000 ? delay : undefined;
}
