// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPlaylistTextInPage } from "../src/extension/content-script.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page-context manifest fetch", () => {
  it("uses the page's default credentials first for wildcard-CORS CDNs", async () => {
    const calls: Array<{ credentials?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ credentials: init?.credentials });
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new TextEncoder().encode("#EXTM3U").buffer,
        };
      }),
    );
    const result = await fetchPlaylistTextInPage("https://cdn.test/master.m3u8");
    expect(result).toEqual({ ok: true, text: "#EXTM3U" });
    expect(calls).toEqual([{ credentials: "same-origin" }]);
  });

  it("retries with cookies when the server rejects an anonymous request", async () => {
    const credentials: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        credentials.push(init?.credentials);
        if (credentials.length === 1) {
          return { ok: false, status: 403, body: null };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new TextEncoder().encode("#EXTM3U").buffer,
        };
      }),
    );
    const result = await fetchPlaylistTextInPage("https://cdn.test/master.m3u8");
    expect(result).toEqual({ ok: true, text: "#EXTM3U" });
    expect(credentials).toEqual(["same-origin", "include"]);
  });

  it("reports the readable 403 when the cookie retry is blocked by wildcard CORS", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: false,
            status: 403,
            body: { cancel: async () => undefined },
          };
        }
        throw new TypeError("Failed to fetch");
      }),
    );
    const result = await fetchPlaylistTextInPage("https://cdn.test/master.m3u8");
    expect(result).toEqual({ ok: false, error: "HTTP 403" });
    expect(calls).toBe(2);
  });
});
