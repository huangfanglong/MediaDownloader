/**
 * What a page may read on a download's behalf.
 */
import { describe, expect, it, vi } from "vitest";
import { PageContext } from "../src/extension/page-context.js";
import type { DownloadingEntry } from "../src/extension/session-state.js";
import type { CorsResponseRule } from "../src/transfer/fetch.js";
import { planFor } from "./helpers/worker-harness.js";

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

describe("page-context requests", () => {
  it("lets only the originating tab read the download's own host, for one request", async () => {
    const { context, rules, removed, sent } = build();
    expect(await context.fetchBytes("d1", "https://cdn.test/show/s1.ts", "bytes=0-99")).toBe("AAAA");
    expect(rules).toHaveLength(1);
    expect(rules[0]?.condition.tabIds).toEqual([7]);
    expect(new RegExp(rules[0]?.condition.regexFilter ?? "", "u").test("https://cdn.test/show/s1.ts")).toBe(true);
    expect(new RegExp(rules[0]?.condition.regexFilter ?? "", "u").test("https://cdn.test/account")).toBe(false);
    expect(removed).toEqual([rules[0]?.id]);
    expect(sent).toEqual([{ tabId: 7, data: { url: "https://cdn.test/show/s1.ts", range: "bytes=0-99" } }]);
  });

  it("does not open another site's answers to the page because a playlist names them", async () => {
    const { context, rules } = build();
    await context.fetchBytes("d1", "https://mail.test/inbox.json");
    expect(rules).toEqual([]);
  });

  it("refuses private addresses and downloads that are over", async () => {
    const { context, sent } = build();
    expect(await context.fetchBytes("d1", "http://192.168.0.1/config")).toBeUndefined();
    expect(await context.fetchBytes("gone", "https://cdn.test/show/s1.ts")).toBeUndefined();
    expect(sent).toEqual([]);
  });
});
