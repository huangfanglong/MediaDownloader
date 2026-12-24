/**
 * Following redirects one checked step at a time.
 *
 * `fetch` can follow a redirect or refuse it, but it never says where a refused one pointed to. Left
 * to follow by itself, the browser contacts every stop on the way - a router on the user's network
 * included - before the extension can object. The browser does report the target of a refused
 * redirect as a web request event, so downloads refuse all of them and the service decides about
 * each next address before it is requested.
 */
import type { DownloadPlan } from "../core/types.js";
import { TransferStrategy } from "../core/types.js";
import { headersForPlan } from "../transfer/fetch.js";
import { isSafeManifestChildUrl } from "../transfer/url-safety.js";
import { BoundedCache } from "./bounded-cache.js";

/** Stops one download may be sent through; browsers give up at 20. */
export const MAX_REDIRECTS = 10;

/** The failed request and the event about its redirect arrive over different channels. */
const EVENT_WAIT_MS = 300;
const EVENT_POLL_MS = 25;

const DIRECT_STRATEGIES: ReadonlySet<string> = new Set([
  TransferStrategy.HttpAudioVideoOneSource,
  TransferStrategy.HttpAudioVideoOneSourceJsFetch,
  TransferStrategy.HttpAudioVideoTwoSourcesJsFetch,
  TransferStrategy.HttpStripAudioJsFetch,
]);

const withoutFragment = (raw: string): string => raw.split("#", 1)[0] ?? raw;

export type RedirectStep =
  | { kind: "none" }
  | { kind: "refused"; error: string }
  | { kind: "next"; plan: DownloadPlan };

export class Redirects {
  /** Refused redirects of the last minute: requested address -> where it pointed to. */
  private readonly targets = new BoundedCache<string, string>(100, 60_000);

  /** @param ownOrigin origin of this extension; other sites' redirects are none of its business. */
  constructor(private readonly ownOrigin: string) {}

  note(details: { url: string; tabId: number; initiator?: string; redirectUrl: string }): void {
    if (details.tabId !== -1 || details.initiator !== this.ownOrigin) return;
    this.targets.set(withoutFragment(details.url), details.redirectUrl);
  }

  /** What to do after `plan` failed: ask at the address its server pointed to, or give up. */
  async after(plan: DownloadPlan): Promise<RedirectStep> {
    // YouTube has its own fallback, and playlists are only read at addresses they were found at.
    if (plan.is_youtube || !DIRECT_STRATEGIES.has(plan.strategy)) return { kind: "none" };
    for (let waited = 0; waited <= EVENT_WAIT_MS; waited += EVENT_POLL_MS) {
      for (const source of ["url", "url_audio"] as const) {
        const from = plan[source];
        if (from === undefined) continue;
        const target = this.take(from);
        if (target !== undefined) return this.step(plan, source, from, target);
      }
      await new Promise((resolve) => setTimeout(resolve, EVENT_POLL_MS));
    }
    return { kind: "none" };
  }

  private take(from: URL): string | undefined {
    const key = withoutFragment(from.href);
    const target = this.targets.get(key);
    this.targets.delete(key);
    return target;
  }

  private step(plan: DownloadPlan, source: "url" | "url_audio", from: URL, target: string): RedirectStep {
    // Captured headers stay with the origin they were captured on, wherever the file moved to.
    const captureOrigin =
      plan.headers_origin !== undefined && plan.headers_origin !== "" ? plan.headers_origin : plan.url.origin;
    let next: URL;
    try {
      next = new URL(target, from);
    } catch {
      return { kind: "refused", error: "The server redirected to an invalid address" };
    }
    if (!isSafeManifestChildUrl(next, captureOrigin)) {
      const where = next.hostname === "" ? `scheme ${next.protocol}` : `host ${next.hostname}`;
      return { kind: "refused", error: `Redirect to ${where} refused by URL-safety gate` };
    }
    return {
      kind: "next",
      plan: {
        ...plan,
        [source]: next,
        // The page headers (Referer, Origin, Sec-Fetch-Site) described the old address.
        headers: headersForPlan(plan.headers),
        headers_origin: captureOrigin,
      },
    };
  }
}
