import type { DownloadPlan } from "../core/types.js";
import type { HeaderPair } from "../discovery/engine.js";
import { buildDnrRule, sanitizeReplayHeaders, type DnrRule } from "../transfer/fetch.js";
import { MAX_CAPTURED_HEADER_LENGTH, MAX_CAPTURED_URL_LENGTH } from "../transfer/capture-limits.js";
import type { NetworkGateway } from "./gateways.js";

const HEADER_REPLAY_TTL_MS = 10 * 60 * 1000;
/** Expired entries are swept at most this often; the entry cap is still enforced on insert. */
const HEADER_REPLAY_PRUNE_INTERVAL_MS = 60_000;
const HEADER_REPLAY_CAP = 300;
const MAX_CAPTURED_HEADERS = 60;
const MAX_ACTIVE_DNR_RULES = 700;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const VOLATILE_QUERY_PARAMS = new Set([
  "range", "rn", "rbuf", "bytestart", "byteend",
  "mx", "mh", "mm", "mn", "ms", "mv", "mvi", "pl", "initcwndbps", "met", "cps", "xpc", "c",
]);

interface CapturedHeaders {
  headers: HeaderPair[];
  at: number;
  scheme: string;
  tabId?: number;
  frameId?: number;
  initiator?: string;
}

const PAGE_CONTEXT_HEADERS = ["referer", "origin", "sec-fetch-site"] as const;

/** Hostnames that share the same site (the last two labels, a deliberately small approximation). */
function sameSite(first: string, second: string): boolean {
  const a = first.toLowerCase().split(".");
  const b = second.toLowerCase().split(".");
  return a.length >= 2 && b.length >= 2 && a.at(-1) === b.at(-1) && a.at(-2) === b.at(-2);
}

/**
 * Browser-managed request headers a page's own fetch would carry. A worker request has no page
 * as its initiator, so a bot-protection layer that checks the page context sees "Sec-Fetch-Site:
 * none" and no Referer/Origin, even though every player request carries them. Mirror the browser's
 * default referrer policy so the download request looks like the request the page already makes.
 */
function pageContextHeaders(target: URL, pageUrl: string | undefined): Headers {
  const headers = new Headers();
  if (pageUrl === undefined) return headers;
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return headers;
  }
  if (page.protocol !== "http:" && page.protocol !== "https:") return headers;
  const referer =
    page.origin === target.origin
      ? `${page.origin}${page.pathname}${page.search}`
      : page.protocol === "https:" && target.protocol === "http:"
        ? undefined
        : `${page.origin}/`;
  if (referer !== undefined) headers.set("referer", referer);
  if (page.origin !== target.origin) headers.set("origin", page.origin);
  headers.set(
    "sec-fetch-site",
    page.origin === target.origin
      ? "same-origin"
      : sameSite(page.hostname, target.hostname)
        ? "same-site"
        : "cross-site",
  );
  return sanitizeReplayHeaders(headers);
}

/**
 * Normalise a URL for header replay while preserving the media asset identity.
 *
 * This runs for every sniffed request, so it must not rewrite the query unless a volatile
 * parameter is actually present: every `searchParams.delete` re-serialises the URL, and doing
 * that twenty times per request dominated the webRequest handler.
 */
export function normalizeHeaderReplayUrl(
  raw: string | URL,
): { href: string; scheme: string; assetKey?: string } {
  try {
    const url = typeof raw === "string" ? new URL(raw) : raw;
    let volatile = false;
    for (const key of url.searchParams.keys()) {
      if (!VOLATILE_QUERY_PARAMS.has(key)) continue;
      volatile = true;
      break;
    }
    let normalized = url;
    if (volatile) {
      // Work on a copy: rewrite the query without touching a URL the caller may still use.
      normalized = new URL(url.href);
      for (const param of VOLATILE_QUERY_PARAMS) normalized.searchParams.delete(param);
    }
    const id = normalized.searchParams.get("id");
    const itag = normalized.searchParams.get("itag");
    return {
      href: normalized.href,
      scheme: normalized.protocol,
      ...(id && itag ? { assetKey: `${normalized.protocol}//${normalized.host}${normalized.pathname}|${id}|${itag}` } : {}),
    };
  } catch {
    return { href: typeof raw === "string" ? raw : String(raw), scheme: "" };
  }
}

function originOf(raw: string): string | undefined {
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/** Captured request headers and the session rules used to replay them. */
export class HeaderReplay {
  private readonly capturedHeaders = new Map<string, CapturedHeaders>();
  private readonly activeRuleIds = new Set<number>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly network: NetworkGateway,
    private readonly now: () => number,
    /** `chrome.runtime.id`; limits the rules to requests this extension makes itself. */
    private readonly extensionId?: string,
  ) {}

  remember(
    rawUrl: string | URL,
    headers: HeaderPair[],
    context: { tabId?: number; frameId?: number; initiator?: string } = {},
  ): void {
    const href = typeof rawUrl === "string" ? rawUrl : rawUrl.href;
    if (href.length > MAX_CAPTURED_URL_LENGTH) return;
    const now = this.now();
    // Expired captures do not need to be swept on every request: the cap bounds memory and a
    // periodic sweep keeps the replay window close to the TTL.
    if (now - this.lastPruneAt >= HEADER_REPLAY_PRUNE_INTERVAL_MS) {
      this.lastPruneAt = now;
      this.prune(now);
    }
    const normalized = normalizeHeaderReplayUrl(rawUrl);
    const safe = headers
      .filter((header) => header.value !== undefined)
      .filter((header) => HEADER_NAME.test(header.name))
      .filter((header) => (header.value as string).length <= MAX_CAPTURED_HEADER_LENGTH)
      .filter((header) => !/[\r\n\0]/.test(header.value as string))
      .slice(0, MAX_CAPTURED_HEADERS);
    if (safe.length === 0) return;
    const entry = {
      headers: safe,
      at: now,
      scheme: normalized.scheme,
      ...(context.tabId !== undefined ? { tabId: context.tabId } : {}),
      ...(context.frameId !== undefined ? { frameId: context.frameId } : {}),
      ...(context.initiator !== undefined ? { initiator: context.initiator } : {}),
    };
    const captureKey = (key: string): string => `${context.tabId ?? "none"}|${key}`;
    this.capturedHeaders.set(captureKey(normalized.href), entry);
    if (normalized.assetKey !== undefined) this.capturedHeaders.set(captureKey(normalized.assetKey), entry);
    // The cap is the hard memory bound, so it is enforced per insert; it rarely fires.
    if (this.capturedHeaders.size > HEADER_REPLAY_CAP) this.prune(now);
  }

  async apply(
    plan: DownloadPlan,
    context: { tabId?: number; initiator?: string; pageUrl?: string } = {},
  ): Promise<number[]> {
    // Signed googlevideo URLs authorise themselves. Replaying page context can make them fail.
    if (plan.is_youtube && /(^|\.)googlevideo\.com$/iu.test(plan.url.hostname)) return [];
    const merged = sanitizeReplayHeaders(plan.headers);
    this.prune(this.now());
    const normalized = normalizeHeaderReplayUrl(plan.url.href);
    const candidate =
      context.tabId === undefined
        ? undefined
        : this.capturedHeaders.get(`${context.tabId}|${normalized.href}`) ??
          (normalized.assetKey !== undefined
            ? this.capturedHeaders.get(`${context.tabId}|${normalized.assetKey}`)
            : undefined);
    const captured =
      candidate !== undefined &&
      candidate.scheme === plan.url.protocol &&
      context.tabId !== undefined &&
      candidate.tabId === context.tabId &&
      (context.initiator === undefined ||
        candidate.initiator === undefined ||
        originOf(candidate.initiator) === context.initiator)
        ? candidate
        : undefined;
    if (captured) {
      const pairs = captured.headers.map((header) => [header.name, header.value ?? ""] as [string, string]);
      for (const [name, value] of sanitizeReplayHeaders(pairs)) merged.set(name, value);
    }
    // Captured cookies are never replayed: the download request already sends the browser's own
    // cookie jar, and a captured Cookie header can be stale by the time a segment is fetched.
    merged.delete("cookie");
    const replayedNames = new Set(merged.keys());

    // Page-context headers must be replayed on every request for the media host, not only on the
    // manifest URL: segments are fetched later by the worker and are rejected by the same gate.
    const contexts: Array<{ origin: string; headers: Headers }> = [];
    const capturedContext = new Map<string, string>();
    for (const name of PAGE_CONTEXT_HEADERS) {
      const value = merged.get(name);
      if (value !== null) capturedContext.set(name, value);
    }
    const pageTargets = [plan.url, ...(plan.url_audio === undefined ? [] : [plan.url_audio])];
    for (const target of pageTargets) {
      const contextHeaders = pageContextHeaders(target, context.pageUrl);
      if (contextHeaders.keys().next().done === true) continue;
      // A captured request header is the most faithful value; the synthesized one is the fallback.
      for (const [name, value] of capturedContext) contextHeaders.set(name, value);
      for (const name of contextHeaders.keys()) replayedNames.add(name);
      if (!contexts.some((entry) => entry.origin === target.origin)) {
        contexts.push({ origin: target.origin, headers: contextHeaders });
      }
    }
    if (contexts.length > 0) {
      for (const name of PAGE_CONTEXT_HEADERS) merged.delete(name);
    }

    const rules: DnrRule[] = [];
    const scope = this.extensionId === undefined ? {} : { initiatorDomain: this.extensionId };
    if (merged.keys().next().done !== true) {
      const rule = buildDnrRule({
        ...scope,
        id: this.newRuleId(rules),
        exactUrl: `${plan.url.origin}${plan.url.pathname}${plan.url.search}`,
        headers: merged,
      });
      rules.push(rule);
    }
    for (const entry of contexts) {
      rules.push(
        buildDnrRule({
          ...scope,
          id: this.newRuleId(rules),
          origin: entry.origin,
          headers: entry.headers,
        }),
      );
    }

    return this.install(rules, plan.url.hostname, [...replayedNames]);
  }

  /**
   * Cover one more host of a running download: a server redirected a request there. The browser
   * would send the page's headers along, so a request made in its place has to carry them, too.
   */
  async extend(target: URL, pageUrl: string | undefined): Promise<number[]> {
    if (/(^|\.)googlevideo\.com$/iu.test(target.hostname)) return [];
    const headers = pageContextHeaders(target, pageUrl);
    if (headers.keys().next().done === true) return [];
    const scope = this.extensionId === undefined ? {} : { initiatorDomain: this.extensionId };
    const rule = buildDnrRule({ ...scope, id: this.newRuleId([]), origin: target.origin, headers });
    return this.install([rule], target.hostname, [...headers.keys()]);
  }

  private async install(rules: DnrRule[], host: string, names: string[]): Promise<number[]> {
    if (rules.length === 0) return [];
    if (this.activeRuleIds.size + rules.length > MAX_ACTIVE_DNR_RULES) {
      console.warn("[media-downloader] DNR rule budget exhausted; skipping header replay");
      return [];
    }
    try {
      await this.network.updateSessionRules({ addRules: rules });
      for (const rule of rules) this.activeRuleIds.add(rule.id);
      console.info("[media-downloader] replayed", names.length, "request headers for", host, "[", names.join(","), "]");
      return rules.map((rule) => rule.id);
    } catch (error) {
      console.warn("[media-downloader] header replay failed", error);
      return [];
    }
  }

  private newRuleId(existing: Array<{ id: number }>): number {
    for (;;) {
      const id = Math.ceil(Math.random() * 1e8);
      if (!this.activeRuleIds.has(id) && !existing.some((rule) => rule.id === id)) return id;
    }
  }

  async remove(ruleIds: number[]): Promise<void> {
    if (ruleIds.length === 0) return;
    try {
      await this.network.updateSessionRules({ removeRuleIds: ruleIds });
      for (const id of ruleIds) this.activeRuleIds.delete(id);
    } catch (error) {
      console.warn("[media-downloader] header rule removal failed", error);
    }
  }

  async clearStaleRules(): Promise<void> {
    try {
      const rules = await this.network.getSessionRules();
      const ids = rules.map((rule) => rule.id);
      if (ids.length === 0) return;
      await this.network.updateSessionRules({ removeRuleIds: ids });
      console.info("[media-downloader] cleared", ids.length, "stale header rule(s)");
    } catch (error) {
      console.warn("[media-downloader] stale rule cleanup failed", error);
    }
  }

  private prune(now: number): void {
    for (const [key, entry] of this.capturedHeaders) {
      if (now - entry.at > HEADER_REPLAY_TTL_MS) this.capturedHeaders.delete(key);
    }
    while (this.capturedHeaders.size > HEADER_REPLAY_CAP) {
      const oldest = this.capturedHeaders.keys().next();
      if (oldest.done) break;
      this.capturedHeaders.delete(oldest.value);
    }
  }
}
