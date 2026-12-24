/**
 * What a page may read on a download's behalf.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageContext } from "../src/extension/page-context.js";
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
  const context = new PageContext({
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
          return { ok: true, base64: "AAAA" };
        }),
      },
    } as never,
  });
  return { context, rules, removed, sent };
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
    expect(await context.fetchBytes("d1", segment, "bytes=0-99")).toBe("AAAA");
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
