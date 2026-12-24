/**
 * Following redirects one checked stop at a time.
 *
 * `fetch` can follow a redirect or refuse it, but it never says where a refused one pointed to. Left
 * to follow by itself, the browser contacts every stop on the way - a router on the user's network
 * included - before the extension can object. The browser does report a refused redirect as a web
 * request event, so requests refuse all of them, and whoever sees those events decides about each
 * next address before it is requested.
 */
import type { FetchLike } from "./fetch.js";
import { newRequestMark } from "./request-mark.js";
import { RefusedAddressError } from "./retry.js";

/** Stops one request may be sent through; browsers give up at 20. */
export const MAX_REDIRECTS = 10;

export const TOO_MANY_REDIRECTS = "The server redirected too many times";

/** Why a request failed, as far as redirects are concerned. */
export type RedirectStep =
  /** It was not redirected. */
  | { kind: "none" }
  /** It was sent to an address that must not be contacted. */
  | { kind: "refused"; error: string }
  | { kind: "next"; url: string };

/** What is known about the failed request that carried `mark`. */
export type NextStop = (mark: string, signal?: AbortSignal) => Promise<RedirectStep>;

/**
 * A `fetch` that follows redirects this way. Headers given for the first address stay with its
 * origin; only the byte range is part of the request itself and goes along.
 */
export function checkedFetch(base: FetchLike, nextStop: NextStop): FetchLike {
  return async (url, { headers: given, ...init } = {}) => {
    let current = url;
    let headers = given;
    for (let hop = 0; ; hop += 1) {
      const mark = newRequestMark();
      try {
        return await base(current, { ...init, ...(headers ? { headers } : {}), redirect: "error", mark });
      } catch (error) {
        if (init.signal?.aborted) throw error;
        const step = await nextStop(mark, init.signal);
        if (step.kind === "none") throw error;
        if (step.kind === "refused") throw new RefusedAddressError(step.error);
        if (hop >= MAX_REDIRECTS) throw new RefusedAddressError(TOO_MANY_REDIRECTS);
        if (new URL(step.url).origin !== new URL(current).origin) {
          const range = headers?.get("range") ?? undefined;
          headers = range === undefined ? undefined : new Headers({ range });
        }
        current = step.url;
      }
    }
  };
}
