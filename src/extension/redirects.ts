/**
 * The service's knowledge about failed requests of this extension: where a server wanted to send
 * them, and whether that address may be contacted (see transfer/checked-fetch.ts).
 */
import type { RedirectStep } from "../transfer/checked-fetch.js";
import { markOf, newRequestMark, withMark, withoutFragment } from "../transfer/request-mark.js";
import { isSafeManifestChildUrl } from "../transfer/url-safety.js";

/** The part of a web request event that matters here; `redirectUrl` only when it is a redirect. */
export interface FailedRequest {
  url: string;
  tabId: number;
  initiator?: string;
  redirectUrl?: string;
  /** Chromium's name of the failure. */
  error?: string;
}

/** The request was ended by whoever made it. */
const GIVEN_UP = "net::ERR_ABORTED";

/**
 * How long to wait for the event that ends a failed request. It normally precedes the question.
 * The browser reports nothing at all about a request it blocks before sending it.
 */
const PATIENCE_MS = 2_000;

/** Requests remembered at once; far more than can be running. */
const MAX_REPORTS = 500;

interface Report {
  /** Settled by the first event about the request: a redirect is reported before the failure. */
  settle: (request: FailedRequest) => void;
  settled: Promise<FailedRequest>;
}

export class Redirects {
  private readonly reports = new Map<string, Report>();

  /** @param ownOrigin origin of this extension, the initiator of its own requests. */
  constructor(private readonly ownOrigin: string) {}

  /** Address for a request that a page is about to make on the extension's behalf. */
  addressForPage(url: URL): string {
    const mark = newRequestMark();
    this.reportOf(mark);
    return withMark(url.href, mark);
  }

  /** Take a "redirected" or "failed" event; anything that is not our own request is ignored. */
  note(request: FailedRequest): void {
    const mark = markOf(request.url);
    if (mark === undefined) return;
    // A page repeats a request that hangs under the same mark, and it is the last one that counts.
    if (request.redirectUrl === undefined && request.error === GIVEN_UP) return;
    const isOurs = request.tabId === -1 && request.initiator === this.ownOrigin;
    if (isOurs || this.reports.has(mark)) this.reportOf(mark).settle(request);
  }

  /** Why the request with this mark failed, and where to go from there. Ask once per request. */
  async next(mark: string | undefined): Promise<RedirectStep> {
    if (mark === undefined) return { kind: "none" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = await Promise.race([
      this.reportOf(mark).settled,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PATIENCE_MS);
      }),
    ]);
    clearTimeout(timer);
    this.reports.delete(mark);
    if (request?.redirectUrl === undefined) return { kind: "none" };
    let target: URL;
    let from: URL;
    try {
      from = new URL(request.url);
      // Without a fragment of its own a redirect target inherits the one of the request: our mark.
      target = new URL(withoutFragment(request.redirectUrl), from);
    } catch {
      return { kind: "refused", error: "The server redirected to an invalid address" };
    }
    // Like an address in a playlist: a private one is fine for a server that is that host itself.
    if (!isSafeManifestChildUrl(target, from.origin)) {
      const where = target.hostname === "" ? `scheme ${target.protocol}` : `host ${target.hostname}`;
      return { kind: "refused", error: `Redirect to ${where} refused by URL-safety gate` };
    }
    return { kind: "next", url: target.href };
  }

  private reportOf(mark: string): Report {
    const known = this.reports.get(mark);
    if (known !== undefined) return known;
    let settle: Report["settle"] = () => undefined;
    const settled = new Promise<FailedRequest>((resolve) => {
      settle = resolve;
    });
    const report = { settle, settled };
    this.reports.set(mark, report);
    for (const oldest of this.reports.keys()) {
      if (this.reports.size <= MAX_REPORTS) break;
      this.reports.delete(oldest);
    }
    return report;
  }
}
