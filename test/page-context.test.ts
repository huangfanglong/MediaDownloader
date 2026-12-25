/**
 * What a page may read on a download's behalf.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageContext } from "../src/extension/page-context.js";
import { Redirects } from "../src/extension/redirects.js";
import type { DownloadingEntry } from "../src/extension/session-state.js";
import { WorkerClient } from "../src/extension/worker-client.js";
import type { CorsResponseRule } from "../src/transfer/fetch.js";
import { makeWorker, planFor, reply } from "./helpers/worker-harness.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function build() {
  const rules: CorsResponseRule[] = [];
  const removed: number[] = [];
  const sent: Array<{ tabId: number; data: unknown }> = [];
  const redirects = new Redirects("chrome-extension://fake");
  /** What the page answers; by default it always succeeds. */
  const page = { answer: (_url: string): object => ({ ok: true, base64: "AAAA", text: "#EXTM3U" }) };
  const context = new PageContext({
    redirects,
    entryFor: (id) =>
      id === "d1"
        ? ({
            download_args: planFor("https://cdn.test/show/index.m3u8"),
            media: { initiator: new URL("https://site.test/watch") },
            meta: { tab_id: 7 },
          } as unknown as DownloadingEntry)
        : undefined,
    gateway: {
      network: {
        updateSessionRules: async (options: { addRules?: CorsResponseRule[]; removeRuleIds?: number[] }) => {
          rules.push(...(options.addRules ?? []));
          removed.push(...(options.removeRuleIds ?? []));
        },
      },
      runtime: {
        sendToTab: vi.fn(async (tabId: number, envelope: { msg: { data: unknown } }) => {
          sent.push({ tabId, data: envelope.msg.data });
          return page.answer((envelope.msg.data as { url: string }).url);
        }),
      },
    } as never,
  });
  return { context, rules, removed, sent, redirects, page };
}

/** The addresses a rule applies to, the way the browser matches them. */
const matches = (rule: CorsResponseRule | undefined, url: string): boolean =>
  new RegExp(rule?.condition.regexFilter ?? "(?!)", "u").test(url);

describe("page-context requests", () => {
  it.each([
    ["the download's own host", "https://cdn.test/show/s1.ts"],
    ["another host the playlist names", "https://mail.test/inbox.json"],
  ])("let only our own request read %s back, and only in the originating tab", async (_name, segment) => {
    const { context, rules, removed, sent } = build();
    expect(await context.fetchBytes("d1", segment, "bytes=0-99")).toEqual({ base64: "AAAA" });
    expect(rules).toHaveLength(1);
    expect(rules[0]?.condition.tabIds).toEqual([7]);
    expect(removed).toEqual([rules[0]?.id]);
    const { url, range } = sent[0]?.data as { url: string; range: string };
    expect([url.split("#")[0], range]).toEqual([segment, "bytes=0-99"]);
    expect(matches(rules[0], url)).toBe(true);
    // The page knows the address and can ask for it while the rule is active. It must stay unreadable.
    expect(matches(rules[0], segment)).toBe(false);
    expect(matches(rules[0], `${segment}#${"0".repeat(36)}`)).toBe(false);
  });

  it("use a new mark for every request", async () => {
    const { context, sent } = build();
    for (let count = 0; count < 2; count += 1) await context.fetchBytes("d1", "https://cdn.test/show/s1.ts");
    expect(new Set(sent.map((request) => (request.data as { url: string }).url)).size).toBe(2);
  });

  it("refuse private addresses and downloads that are over", async () => {
    const { context, sent } = build();
    expect(await context.fetchBytes("d1", "http://192.168.0.1/config")).toBeUndefined();
    expect(await context.fetchBytes("gone", "https://cdn.test/show/s1.ts")).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("go from stop to stop, each checked, marked and readable on its own", async () => {
    const { context, rules, removed, sent, redirects, page } = build();
    const hops: Record<string, string> = {
      "https://cdn.test/show/s1.ts": "https://edge.test/s1.ts",
      "https://edge.test/s1.ts": "https://store.test/s1.ts",
    };
    page.answer = (address) => {
      const target = hops[address.split("#")[0] ?? ""];
      if (target === undefined) return { ok: true, base64: "BBBB" };
      redirects.note({ url: address, tabId: 7, initiator: "https://site.test", redirectUrl: target });
      return { ok: false, error: "TypeError: Failed to fetch", lost: true };
    };
    expect(await context.fetchBytes("d1", "https://cdn.test/show/s1.ts")).toEqual({ base64: "BBBB" });
    const asked = sent.map((request) => (request.data as { url: string }).url);
    expect(asked.map((url) => url.split("#")[0])).toEqual([...Object.keys(hops), "https://store.test/s1.ts"]);
    // One rule per stop, for exactly that request, and none left over.
    expect(rules.map((rule, index) => asked.map((url) => matches(rule, url)).indexOf(true) === index)).toEqual([true, true, true]);
    expect(removed).toEqual(rules.map((rule) => rule.id));
  });

  it("stop before an address in the private network, wherever it comes up", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { context, sent, redirects, page } = build();
    page.answer = (address) => {
      redirects.note({ url: address, tabId: 7, initiator: "https://site.test", redirectUrl: "http://192.168.0.1/admin" });
      return { ok: false, error: "HTTP 403", lost: true };
    };
    expect(await context.fetchText("d1", "https://cdn.test/show/index.m3u8")).toBeUndefined();
    expect(await context.fetchBytes("d1", "https://cdn.test/show/s1.ts")).toBeUndefined();
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain("192.168");
  });

  it("tell a page that is closed from one that does not answer", async () => {
    const { redirects } = build();
    let isOpen = true;
    const context = new PageContext({
      redirects,
      entryFor: () =>
        ({
          download_args: planFor("https://cdn.test/show/index.m3u8"),
          media: { initiator: new URL("https://site.test/watch") },
          meta: { tab_id: 7 },
        }) as never,
      gateway: {
        network: { updateSessionRules: async () => undefined },
        runtime: { sendToTab: async () => Promise.reject(new Error("Receiving end does not exist")) },
        scripting: { executeInTab: async () => Promise.reject(new Error("Cannot access the page")) },
        tabs: { get: async (id: number) => (isOpen ? { id } : undefined) },
      } as never,
    });
    expect(await context.fetchBytes("d1", "https://cdn.test/show/s1.ts")).toBeUndefined();
    isOpen = false;
    expect(await context.fetchBytes("d1", "https://cdn.test/show/s1.ts")).toEqual({ isPageGone: true });
  });

  it("report where a manifest came from in the end", async () => {
    const { context, redirects, page } = build();
    page.answer = (address) => {
      if (address.startsWith("https://edge.test/")) return { ok: true, text: "#EXTM3U" };
      redirects.note({ url: address, tabId: 7, initiator: "https://site.test", redirectUrl: "https://edge.test/7/index.m3u8" });
      return { ok: false, error: "TypeError: Failed to fetch", lost: true };
    };
    expect(await context.fetchText("d1", "https://cdn.test/show/index.m3u8")).toEqual({
      text: "#EXTM3U",
      url: "https://edge.test/7/index.m3u8",
    });
  });

  it("finish a stream whose master, playlist and segments live on three hosts", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:three-hosts");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const plan = planFor("https://api.test/master.m3u8");
    const texts: Record<string, string> = {
      "https://api.test/master.m3u8": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://video.test/v.m3u8",
      "https://video.test/v.m3u8": "#EXTM3U\n#EXTINF:6,\nhttps://cdn.test/s0.ts\n#EXTINF:6,\nhttps://cdn.test/s1.ts\n#EXT-X-ENDLIST",
    };
    // The CDN refuses the worker. It answers the page, but its wildcard CORS header is only good
    // enough for a request with cookies while a rule for exactly that request is active.
    const { worker, hub, written } = makeWorker(async (url) => (texts[url] === undefined ? reply(403) : reply(200, texts[url])));
    worker.start();
    let active: CorsResponseRule[] = [];
    const context = new PageContext({
      redirects: new Redirects("chrome-extension://fake"),
      entryFor: () => ({ download_args: plan, media: { initiator: new URL("https://site.test/watch") }, meta: { tab_id: 7 } }) as never,
      gateway: {
        network: {
          updateSessionRules: async (options: { addRules?: CorsResponseRule[]; removeRuleIds?: number[] }) => {
            active = [...active.filter((rule) => !options.removeRuleIds?.includes(rule.id)), ...(options.addRules ?? [])];
          },
        },
        runtime: {
          sendToTab: async (_tab: number, envelope: { msg: { data: { url: string } } }) =>
            active.some((rule) => matches(rule, envelope.msg.data.url))
              ? { ok: true, base64: btoa("x".repeat(600)) }
              : { ok: false, error: "TypeError: Failed to fetch" },
        },
      } as never,
    });
    const client = new WorkerClient({
      channel: hub.endpoint("service"),
      offscreen: { ensureDocument: async () => undefined },
      offscreenUrl: "chrome-extension://fake/factory/factory.html",
      readyTimeoutMs: 200,
      onFetchBytes: (request) => context.fetchBytes(request.download_id, request.url, request.range),
    });
    const outcome = await client.download(plan);
    client.dispose();
    expect(outcome.incomplete).toBeUndefined();
    expect(written()["d1.m2ts"]).toHaveLength(1200);
    expect(active).toEqual([]);
  });
});
