// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_ADAPTER_TIMEOUT_MS, fetchWithPageTimeout } from "../src/extension/page-fetch.js";
import { collectInstagramHints } from "../src/extension/page-instagram.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("page adapter hardening", () => {
  it("aborts an adapter request that exceeds the timeout", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const fetchImpl = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;
    const pending = fetchWithPageTimeout(fetchImpl, "https://api.test/data", {});
    const assertion = expect(pending).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(PAGE_ADAPTER_TIMEOUT_MS + 1);
    await assertion;
    expect(aborted).toBe(true);
  });

  it("shares one in-flight Instagram request for the same page", async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;
    const page = "https://www.instagram.com/p/Inflight1/";
    const first = collectInstagramHints(page, fetchImpl);
    const second = collectInstagramHints(page, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    resolveFetch({
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => ({
        items: [{ pk: "1", video_versions: [{ url: "https://cdn.test/a.mp4", width: 640, height: 360 }] }],
      }),
    } as unknown as Response);
    const result = await Promise.all([first, second]);
    expect(result[0]).toHaveLength(1);
    expect(result[1]).toBe(result[0]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
