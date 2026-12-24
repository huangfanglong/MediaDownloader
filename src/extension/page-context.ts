/**
 * Requests the originating page makes on a download's behalf.
 *
 * Some CDNs reject every extension request but answer the page's own. The content script in the
 * frame that reported the media performs those requests and hands the body back.
 */
import { Channel } from "../protocol/channels.js";
import { RELAY_MESSAGES } from "../protocol/rebuild-messages.js";
import { buildCorsResponseRule } from "../transfer/fetch.js";
import { isSafeManifestChildUrl } from "../transfer/url-safety.js";
import type { BrowserGateway, Envelope } from "./gateways.js";
import type { DownloadingEntry } from "./session-state.js";

export interface PageContextDeps {
  gateway: Pick<BrowserGateway, "runtime" | "scripting" | "network">;
  /** The live download a request belongs to; undefined once it ended. */
  entryFor(downloadId: string): DownloadingEntry | undefined;
}

type PageReply = { ok?: unknown; text?: unknown; base64?: unknown; error?: unknown };

const replyOf = (response: unknown): PageReply | undefined =>
  response !== null && typeof response === "object" ? (response as PageReply) : undefined;

export class PageContext {
  constructor(private readonly deps: PageContextDeps) {}

  /** Fetch a manifest in the originating page context when the offscreen worker is rejected. */
  async fetchText(downloadId: string, href: string): Promise<string | undefined> {
    const target = this.resolve(downloadId, href);
    if (typeof target === "string") {
      console.warn(`[media-downloader] page-context manifest fetch ${target}`);
      return undefined;
    }
    const reply = replyOf(
      await this.askFrame(target.entry, target.tabId, {
        msg: {
          name: RELAY_MESSAGES.MediaPlaylistRequest,
          data: { request_id: crypto.randomUUID(), url: target.url.href },
        },
        channel: Channel.FromServiceToInjected,
      }),
    );
    if (reply?.ok === true && typeof reply.text === "string") return reply.text;
    if (typeof reply?.error === "string") {
      console.warn("[media-downloader] page-context manifest fetch failed:", reply.error);
    } else {
      console.warn("[media-downloader] page-context manifest fetch got no response from the page frame");
    }
    return undefined;
  }

  /**
   * Fetch a media segment in the originating page context when the worker is rejected.
   * `range` is the segment's `bytes=<start>-<end>` value; the reply holds exactly those bytes.
   */
  async fetchBytes(downloadId: string, href: string, range?: string): Promise<string | undefined> {
    const target = this.resolve(downloadId, href);
    if (typeof target === "string") return undefined;
    // Marks the request as ours, see allowReadBack.
    const url = new URL(target.url);
    url.hash = crypto.randomUUID();
    const ruleId = await this.allowReadBack(target.entry, target.tabId, url);
    let response: unknown;
    try {
      response = await this.askFrame(target.entry, target.tabId, {
        msg: {
          name: RELAY_MESSAGES.MediaBytesRequest,
          data: { url: url.href, ...(range === undefined ? {} : { range }) },
        },
        channel: Channel.FromServiceToInjected,
      });
    } finally {
      if (ruleId !== undefined) {
        await this.deps.gateway.network
          .updateSessionRules({ removeRuleIds: [ruleId] })
          .catch(() => undefined);
      }
    }
    const reply = replyOf(response);
    if (reply?.ok === true && typeof reply.base64 === "string") return reply.base64;
    if (typeof reply?.error === "string") {
      console.warn("[media-downloader] page-context segment fetch failed:", reply.error);
    }
    return undefined;
  }

  /** Check a request before it reaches a page; a string is the reason it was refused. */
  private resolve(
    downloadId: string,
    href: string,
  ): { entry: DownloadingEntry; tabId: number; url: URL } | string {
    const entry = this.deps.entryFor(downloadId);
    const tabId = entry?.meta.tab_id;
    if (entry === undefined || tabId === undefined) return "has no live tab";
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return "got an invalid URL";
    }
    const headersOrigin = entry.download_args.headers_origin;
    const captureOrigin =
      headersOrigin !== undefined && headersOrigin !== ""
        ? headersOrigin
        : entry.download_args.url.origin;
    if (!isSafeManifestChildUrl(url, captureOrigin)) return "refused an unsafe URL";
    return { entry, tabId, url };
  }

  /**
   * The page carries the cookie and referer context that the worker lacks, but a credentialed
   * fetch cannot read a wildcard-CORS media response. Let this one request read it back.
   *
   * Only this request, not the page: a playlist can name any address as a segment, and a rule for
   * the bare address would let the page's own scripts read it with the user's cookies while it is
   * active - a playlist made for the purpose could expose another site's data. `url` therefore ends
   * in a random fragment. The browser matches rules against it but sends it nowhere, and the
   * content script's request shows up neither in the page's service worker nor in its timings.
   */
  private async allowReadBack(
    entry: DownloadingEntry,
    tabId: number,
    url: URL,
  ): Promise<number | undefined> {
    const origin = entry.media.initiator?.origin ?? entry.meta.url?.origin;
    if (origin === undefined || !/^https?:\/\//u.test(origin)) return undefined;
    const id = Math.ceil(Math.random() * 1e8);
    try {
      await this.deps.gateway.network.updateSessionRules({
        addRules: [buildCorsResponseRule({ id, exactUrl: url.href, origin, tabId })],
      });
      return id;
    } catch (error) {
      console.warn("[media-downloader] page-context CORS rule failed:", error);
      return undefined;
    }
  }

  /** Ask the page frame for a resource, replacing a pre-update content script if needed. */
  private async askFrame(entry: DownloadingEntry, tabId: number, envelope: Envelope): Promise<unknown> {
    const { runtime, scripting } = this.deps.gateway;
    const frameId = entry.media.frame_id ?? 0;
    try {
      const response = await runtime.sendToTab(tabId, envelope, { frameId });
      if (response !== undefined) return response;
    } catch {
      // No bridge in the frame yet; install one and retry below.
    }
    try {
      await scripting.executeInTab(
        tabId,
        () => {
          const scope = globalThis as {
            __mediaDownloaderContentBridgeInstalled?: boolean;
            __mediaDownloaderBridgePing?: () => boolean;
          };
          delete scope.__mediaDownloaderContentBridgeInstalled;
          delete scope.__mediaDownloaderBridgePing;
        },
        [],
        { world: "ISOLATED", frameIds: [frameId] },
      );
      await scripting.executeFilesInTab(tabId, ["content-script.js"], { frameIds: [frameId] });
      return await runtime.sendToTab(tabId, envelope, { frameId });
    } catch {
      return undefined;
    }
  }
}
