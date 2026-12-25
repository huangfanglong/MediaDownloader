// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPlaylistTextInPage, handleMediaStreamRequest } from "../src/extension/content-script.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page-context manifest fetch", () => {
  it("uses the page's default credentials first for wildcard-CORS CDNs", async () => {
    const calls: Array<{ credentials?: string; redirect?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ credentials: init?.credentials, redirect: init?.redirect });
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new TextEncoder().encode("#EXTM3U").buffer,
        };
      }),
    );
    const result = await fetchPlaylistTextInPage("https://cdn.test/master.m3u8");
    expect(result).toEqual({ ok: true, text: "#EXTM3U" });
    expect(calls).toEqual([{ credentials: "same-origin", redirect: "error" }]);
  });

  it("retries with cookies when the server rejects an anonymous request", async () => {
    const credentials: Array<string | undefined> = [];
    const redirects = new Set<string | undefined>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        credentials.push(init?.credentials);
        redirects.add(init?.redirect);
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
    expect([...redirects]).toEqual(["error"]);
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
    // `lost`: the second request may also have been redirected, which only the service can tell.
    expect(result).toEqual({ ok: false, error: "HTTP 403", lost: true });
    expect(calls).toBe(2);
  });

  it("does not call a plain refusal lost", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, body: null })));
    expect(await fetchPlaylistTextInPage("https://cdn.test/master.m3u8")).toEqual({ ok: false, error: "HTTP 404" });
  });

  it.each([
    [
      "leaves a redirect of a file to the service",
      async () => ({ type: "opaqueredirect", status: 0, ok: false, body: null }),
      { error: "Error: the server redirected the request", lost: true },
    ],
    [
      "does not take a lost connection for a redirect",
      async () => Promise.reject(new TypeError("Failed to fetch")),
      { error: "Error: The server could not be reached" },
    ],
  ])("%s", async (_name, answer, report) => {
    const inits: Array<RequestInit | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (inits.push(init), answer())));
    const sent: Array<{ name: string; data: unknown }> = [];
    await handleMediaStreamRequest(
      { sendMessage: async (envelope: { msg: { name: string; data: unknown } }) => (sent.push(envelope.msg), { accepted: true }) } as never,
      { request_id: "r1", url: "https://cdn.test/film.mp4" },
    );
    // "manual" does not follow a redirect any more than "error" does, but can be told from a failure.
    expect(inits.map((init) => init?.redirect)).toEqual(["manual"]);
    expect(sent).toEqual([{ name: RELAY_MESSAGES.MediaStreamError, data: { request_id: "r1", ...report } }]);
  });
});
