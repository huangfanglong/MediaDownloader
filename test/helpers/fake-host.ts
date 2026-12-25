import type { FetchInitLike, FetchLike, FetchResponseLike } from "../../src/transfer/fetch.js";

/** How a server answers one request. Times are real unless the test uses fake timers. */
export interface Delivery {
  /** There is no connection: the request fails at once. */
  isUnreachable?: boolean;
  status?: number;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Time until the answer; Infinity for a server that never gives one. */
  waitMs?: number;
  /** Time the whole body takes; it arrives in ten slices. */
  takeMs?: number;
  /** Nothing more arrives after this many bytes ... */
  hangAt?: number;
  /** ... or the connection breaks there. */
  breakAt?: number;
}

export interface HostRequest {
  url: string;
  range: string | undefined;
  /** 1 for the first request of this URL and range. */
  attempt: number;
}

const SLICES = 10;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer =
      ms === Number.POSITIVE_INFINITY
        ? undefined
        : setTimeout(() => {
            signal?.removeEventListener("abort", stop);
            resolve();
          }, ms);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted === true) stop();
  });
}

function bodyOf(delivery: Delivery, signal: AbortSignal | undefined): FetchResponseLike["body"] {
  const { body = new Uint8Array(), takeMs = 0, hangAt = Infinity, breakAt = Infinity } = delivery;
  const size = Math.max(1, Math.ceil(body.byteLength / SLICES));
  let offset = 0;
  return {
    getReader: () => ({
      read: async () => {
        if (offset >= body.byteLength) return { done: true };
        if (offset >= hangAt) await sleep(Infinity, signal);
        if (offset >= breakAt) throw new TypeError("network error");
        await sleep(takeMs / SLICES, signal);
        const end = Math.min(offset + size, body.byteLength, ...[hangAt, breakAt].filter((at) => at > offset));
        const value = body.slice(offset, end);
        offset = end;
        return { done: false, value };
      },
      cancel: async () => undefined,
    }),
  };
}

/** A `fetch` that is answered by `answer`, plus the requests it received and how many run at once. */
export function fakeHost(answer: (request: HostRequest) => Delivery) {
  const requests: Array<HostRequest & { at: number }> = [];
  const fetchImpl: FetchLike = async (url, init?: FetchInitLike) => {
    const range = init?.headers?.get("range") ?? undefined;
    const attempt = 1 + requests.filter((earlier) => earlier.url === url && earlier.range === range).length;
    requests.push({ url, range, attempt, at: Date.now() });
    const delivery = answer({ url, range, attempt });
    if (delivery.isUnreachable === true) throw new TypeError("Failed to fetch");
    await sleep(delivery.waitMs ?? 0, init?.signal);
    const { status = 200, headers = {} } = delivery;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers(headers),
      body: bodyOf(delivery, init?.signal),
    };
  };
  return { fetchImpl, requests };
}

/** `size` bytes that differ from place to place, so that a repeated or missing part shows. */
export const patterned = (size: number): Uint8Array =>
  Uint8Array.from({ length: size }, (_, index) => (index * 31 + (index >> 8)) & 255);
