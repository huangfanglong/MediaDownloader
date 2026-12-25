/** A direct file whose connection breaks or hangs goes on where it stopped. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchResumable } from "../src/transfer/resume.js";
import { fakeHost, patterned, type Delivery, type HostRequest } from "./helpers/fake-host.js";

const FILM = "https://cdn.test/film.mp4";
const FILE = patterned(10_000);

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Serves FILE with byte ranges; `more` changes single answers. */
const fileHost = (more: (request: HostRequest, index: number) => Delivery | undefined = () => undefined) => {
  let index = 0;
  return fakeHost((request) => {
    const from = Number(/bytes=(\d+)-/u.exec(request.range ?? "")?.[1] ?? 0);
    const base: Delivery = {
      status: request.range === undefined ? 200 : 206,
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(FILE.length - from),
        etag: '"a"',
        ...(request.range === undefined ? {} : { "content-range": `bytes ${from}-${FILE.length - 1}/${FILE.length}` }),
      },
      body: FILE.slice(from),
      takeMs: 1_000,
    };
    index += 1;
    const changed = more(request, index);
    return { ...base, ...changed, headers: { ...base.headers, ...changed?.headers } };
  });
};

async function download(host: ReturnType<typeof fakeHost>, withinMs = 60 * 60_000) {
  const received: number[] = [];
  const onWaiting = vi.fn();
  const running = fetchResumable(host.fetchImpl, FILM, {}, {
    onChunk: (chunk) => {
      received.push(...chunk);
    },
    onWaiting,
  }).then((result) => ({ result, seconds: Date.now() / 1000 }));
  await vi.advanceTimersByTimeAsync(withinMs);
  return { ...(await running), received: Uint8Array.from(received), onWaiting, ranges: host.requests.map(({ range }) => range) };
}

describe("fetchResumable", () => {
  it("is a single plain request when nothing goes wrong", async () => {
    const { result, received, ranges } = await download(fileHost());
    expect(result).toEqual({ tag: "Ok", value: { receivedBytes: FILE.length } });
    expect(received).toEqual(FILE);
    expect(ranges).toEqual([undefined]);
  });

  it.each([
    ["breaks", { breakAt: 4_000 }, 2],
    // Half a minute as long as it is not known how fast this server usually is.
    ["hangs", { hangAt: 4_000 }, 40],
  ] as const)("goes on where a connection that %s stopped", async (_name, failure, limit) => {
    const { result, received, ranges, seconds } = await download(fileHost((_, index) => (index === 1 ? failure : undefined)));
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
    expect(ranges).toEqual([undefined, "bytes=4000-"]);
    expect(seconds).toBeLessThan(limit);
  });

  it("asks again when the first request is never answered", async () => {
    const { result, received, onWaiting } = await download(
      fileHost((_, index) => (index === 1 ? { waitMs: Infinity } : undefined)),
    );
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
    expect(onWaiting).toHaveBeenCalledTimes(1);
  });

  it("collects a file from a server that only sends limited parts", async () => {
    const host = fakeHost(({ range }) => {
      const from = Number(/bytes=(\d+)-/u.exec(range ?? "")?.[1] ?? 0);
      const body = FILE.slice(from, from + 3_000);
      return { status: 206, headers: { "content-range": `bytes ${from}-${from + body.length - 1}/${FILE.length}` }, body };
    });
    const { result, received } = await download(host);
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
  });

  it("keeps trying through an outage, with pauses that grow", async () => {
    const isDown = (): boolean => Date.now() < 60_000;
    const { result, received, onWaiting, ranges, seconds } = await download(
      fileHost((_, index) => (index === 1 ? { breakAt: 5_000 } : isDown() ? { status: 503 } : undefined)),
    );
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
    expect(seconds).toBeLessThan(80);
    expect(ranges.length).toBeLessThan(12);
    expect(onWaiting).toHaveBeenCalled();
  });

  it("still tries when a long silence ends with errors", async () => {
    const { result, received } = await download(
      fileHost((_, index) => {
        if (index === 1) return { breakAt: 5_000 };
        if (Date.now() < 10 * 60_000) return { waitMs: Infinity };
        return Date.now() < 11 * 60_000 ? { status: 502 } : undefined;
      }),
    );
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
  });

  it.each([
    ["is not there any more", { isUnreachable: true }, { kind: "disconnected" }],
    ["stays down", { status: 503 }, { kind: "http", status: 503 }],
  ])("gives up after half an hour when the server %s", async (_name, answer, error) => {
    const { result, seconds } = await download(fileHost((_, index) => (index === 1 ? { breakAt: 5_000 } : answer)));
    expect(result).toMatchObject({ tag: "Err", error });
    expect(seconds).toBeGreaterThan(29 * 60);
    expect(seconds).toBeLessThan(32 * 60);
  });

  it("does not count the time a computer was asleep", async () => {
    let connections = 0;
    const host = fileHost((_, index) => {
      connections = index;
      return index === 1 ? { breakAt: 5_000 } : index < 6 ? { isUnreachable: true } : undefined;
    });
    const received: number[] = [];
    const running = fetchResumable(host.fetchImpl, FILM, {}, { onChunk: (chunk) => void received.push(...chunk) });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(connections).toBeGreaterThan(1);
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await running).tag).toBe("Ok");
    expect(Uint8Array.from(received)).toEqual(FILE);
  });

  it("says why it waits", async () => {
    const reasonsFor = async (trouble: Delivery): Promise<unknown[]> =>
      (await download(fileHost((_, index) => (index === 1 ? { breakAt: 5_000 } : index < 5 ? trouble : undefined)))).onWaiting.mock.calls.flat();
    expect(new Set(await reasonsFor({ isUnreachable: true }))).toEqual(new Set(["no_connection"]));
    expect(new Set(await reasonsFor({ status: 429 }))).toEqual(new Set(["rate_limit"]));
  });

  it.each([
    ["the file is gone", { status: 404 }],
    ["access has expired", { status: 403 }],
    ["the server sends the whole file again", { status: 200, body: FILE }],
    ["the part starts elsewhere", { headers: { "content-range": `bytes 0-9999/${FILE.length}` } }],
    ["the size has changed", { headers: { "content-range": "bytes 5000-19999/20000" } }],
    ["it is another version of the file", { headers: { etag: '"b"' } }],
  ])("ends the download when %s", async (_name, second) => {
    const { result, received, ranges } = await download(
      fileHost((_, index) => (index === 1 ? { breakAt: 5_000 } : second)),
    );
    expect(result.tag).toBe("Err");
    expect(received.length).toBe(5_000);
    expect(ranges.length).toBe(2);
  });

  it("does not accept more than the file has", async () => {
    // The headers promise the rest, but the whole file follows.
    const { result } = await download(fileHost((_, index) => (index === 1 ? { breakAt: 5_000 } : { body: FILE })));
    expect(result).toMatchObject({ tag: "Err", error: { message: "the server sent 15000 bytes of a file that has 10000" } });
  });

  it("notices a file that is too short once the server tells its size", async () => {
    const host = fakeHost(({ range }): Delivery => {
      const from = Number(/bytes=(\d+)-/u.exec(range ?? "")?.[1] ?? 0);
      // The first response has no size, and the second one stops early without an error.
      if (range === undefined) return { headers: { "accept-ranges": "bytes" }, body: FILE, breakAt: 5_000 };
      const end = from === 5_000 ? 8_000 : FILE.length;
      return { status: 206, headers: { "content-range": `bytes ${from}-${FILE.length - 1}/${FILE.length}` }, body: FILE.slice(from, end) };
    });
    const { result, received, ranges } = await download(host);
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
    expect(ranges).toEqual([undefined, "bytes=5000-", "bytes=8000-"]);
  });

  it("does not mind servers of one CDN that disagree about one of two marks", async () => {
    const modified = "Wed, 01 Jan 2025 00:00:00 GMT";
    const { result } = await download(
      fileHost((_, index): Delivery =>
        index === 1
          ? { breakAt: 5_000, headers: { "last-modified": modified } }
          : { headers: { etag: '"other"', "last-modified": modified } },
      ),
    );
    expect(result.tag).toBe("Ok");
  });

  it("cannot continue a compressed body, whose offsets are not ours", async () => {
    const { result, ranges } = await download(
      fileHost(() => ({ breakAt: 5_000, headers: { "content-encoding": "gzip" } })),
    );
    expect(result).toMatchObject({ tag: "Err", error: { kind: "read" } });
    expect(ranges.length).toBe(1);
  });

  it.each([[{ status: 403 }], [{ isUnreachable: true }]])(
    "leaves the first error to the caller as long as nothing has arrived: %o",
    async (answer) => {
      const { result, ranges } = await download(fileHost(() => answer));
      expect(result.tag).toBe("Err");
      expect(ranges.length).toBe(1);
    },
  );

  it("stays with a slow connection when the server cannot continue a file", async () => {
    const { result, received, ranges } = await download(
      fileHost(() => ({ takeMs: 10 * 60_000, headers: { "accept-ranges": "none" } })),
    );
    expect(result.tag).toBe("Ok");
    expect(received).toEqual(FILE);
    expect(ranges.length).toBe(1);
  });
});
