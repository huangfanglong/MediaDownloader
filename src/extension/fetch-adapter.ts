/**
 * The service worker's fetch adapter: hand the browser the whole request instead of picking
 * fields. Every `FetchInitLike` field a caller sets (e.g. the manifest collector's
 * `redirect: "error"`) must survive it; a field picker silently drops each one a future caller
 * begins to use. Forwarding the init object is also what platform fetch does best — it ignores
 * anything it doesn't understand (like the transfer layer's `range`, converted to a header
 * before this adapter is reached).
 *
 * Credentials default to `include`. Media hosts commonly sit behind a bot-protection cookie (for
 * example DDoS-Guard's `__ddg*` cookies) that the page's own requests already carry, so the download
 * must present the same cookie jar as the page. Host permissions cover these requests, so including
 * credentials does not introduce a CORS restriction. Stating the mode explicitly keeps a future
 * adapter change from silently reverting to anonymous requests.
 *
 * The one field the platform has no place for is `mark`, which goes into the URL's fragment.
 */
import type { FetchLike } from "../transfer/fetch.js";
import { withMark } from "../transfer/request-mark.js";

export const fetchAdapter: FetchLike = async (url, init) =>
  (await fetch(init?.mark === undefined ? url : withMark(url, init.mark), {
    credentials: "include",
    ...(init as RequestInit),
  })) as never;
