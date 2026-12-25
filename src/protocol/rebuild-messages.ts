/**
 * Rebuild-only UI messages.
 *
 * These are NOT part of the shipped message catalogue: the original panel renders directly from
 * `chrome.storage` change events, so it never needs a request/snapshot pair. The rebuild uses an
 * explicit snapshot to keep the panel decoupled from internal state shapes. Keeping these names
 * out of `MSG` preserves `test/messages.test.ts` as a parity proof of the original catalogue.
 */
import { Channel, type ChannelValue } from "./channels.js";

export const REBUILD_MESSAGES = {
  /** content → service (channel 1): ask for a `PanelSnapshot`. */
  RequestSession: "request_session",
  /** panel → service (channel 1): the panel opened; warm the download worker for its first click. */
  PrewarmWorker: "prewarm_worker",
  /** service → content (channel 6): serde-encoded `PanelSnapshot`. */
  SessionSnapshot: "session_snapshot",
  /** content → service (channel 1): the page reported which media is focused/playing. */
  MediaFocus: "media_focus",
  /** content → service (channel 0): the tab shows a page that was loaded anew, or an earlier one again. */
  PageOpened: "page_opened",
} as const;

export interface RebuildEnvelope {
  msg: { name: string; data: unknown };
  channel: ChannelValue;
}

/**
 * A panel asks for a snapshot on load and then polls to recover pushes lost while the service
 * worker was asleep. `instance` is a nonce that is fresh for every panel page load: it tells the
 * service that this panel has not received its snapshot yet, so it must be answered even when the
 * content did not change. A poll without a nonce is answered as well.
 */
export interface RequestSessionData {
  instance?: string;
}

export function makeRequestSessionEnvelope(instance?: string): RebuildEnvelope {
  return {
    msg: {
      name: REBUILD_MESSAGES.RequestSession,
      data: instance === undefined ? null : { instance },
    },
    channel: Channel.FromContentToService,
  };
}

/** Ask the service to start its offscreen download worker while the user is still choosing. */
export function makePrewarmWorkerEnvelope(): RebuildEnvelope {
  return {
    msg: { name: REBUILD_MESSAGES.PrewarmWorker, data: null },
    channel: Channel.FromContentToService,
  };
}

/**
 * Page-context transfer relay.
 *
 * Some CDNs (notably googlevideo) reject an extension-initiated fetch even with replayed
 * headers. The page itself is allowed to fetch the media, so the content script streams the body
 * to the service worker, which forwards chunks to the download worker for OPFS staging.
 */
export const RELAY_MESSAGES = {
  MediaStreamRequest: "media_stream_request",
  MediaStreamChunk: "media_stream_chunk",
  /** Nothing arrives in the page at the moment, and why. */
  MediaStreamWaiting: "media_stream_waiting",
  MediaStreamEnd: "media_stream_end",
  MediaStreamError: "media_stream_error",
  WorkerRelayStart: "relay_start",
  WorkerRelayChunk: "relay_chunk",
  WorkerRelayEnd: "relay_end",
  WorkerRelayAbort: "relay_abort",
  /** Worker asks the service to fetch a manifest text in the originating page context. */
  WorkerFetchTextRequest: "fetch_text_request",
  WorkerFetchTextResult: "fetch_text_result",
  WorkerFetchBytesRequest: "fetch_bytes_request",
  WorkerFetchBytesResult: "fetch_bytes_result",
  /** Worker asks the service why a request of its own failed, in case it was redirected. */
  WorkerNextStopRequest: "next_stop_request",
  WorkerNextStopResult: "next_stop_result",
  /** Worker asks the service to give its requests to further servers the page's headers. */
  WorkerHostsRequest: "prepare_hosts_request",
  WorkerHostsResult: "prepare_hosts_result",
  /** Service → content script request to fetch a manifest with page credentials. */
  MediaPlaylistRequest: "media_playlist_request",
  /** Service → content script request to fetch a media segment with page credentials. */
  MediaBytesRequest: "media_bytes_request",
} as const;

export interface MediaStreamRequestData {
  request_id: string;
  url: string;
}

export interface MediaStreamChunkData {
  request_id: string;
  data: string;
  /** Complete media size when the page has verified it from the URL or response headers. */
  total?: number;
}

/** Verdict the service returns for a relayed chunk; false stops the page fetch. */
export interface MediaStreamAck {
  accepted: boolean;
}

export interface MediaStreamEndData {
  request_id: string;
  total: number;
}
