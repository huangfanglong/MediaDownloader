/**
 * Requests of a download have to look like the ones of the page's own player: with the sign-in it sends
 * along, and with the page as the place they come from - also where the parts of a stream live.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DnrRule, FetchLike } from "../src/transfer/fetch.js";
import { connectApp } from "./helpers/connected-app.js";
import { reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const playlist = (base = ""): string =>
  ["#EXTM3U", `#EXT-X-MAP:URI="${base}init.mp4"`, ...[0, 1, 2].map((i) => `#EXTINF:4,\n${base}${i}.m4s`), "#EXT-X-ENDLIST"].join("\n");

describe("a stream behind a sign-in", () => {
  const LIST = "https://api.site.test/live/play.m3u8";
  const TOKEN = { Authorization: "Bearer t" };
  /** Answers nobody without the token. */
  const guarded: FetchLike = async (url, init) =>
    init?.headers?.get("authorization") !== TOKEN.Authorization
      ? reply(401)
      : reply(200, url === LIST ? playlist() : "x".repeat(700));

  it("is downloaded with it, whatever the page reports about the same playlist", async () => {
    const app = await connectApp(guarded);
    await app.request(LIST, { headers: TOKEN });
    await app.hint({ url: LIST, kind: "hls" });
    expect(await app.download()).toMatchObject({ type: "download_success" });
  });

  it("is downloaded with it when the page reported the playlist first", async () => {
    const app = await connectApp(guarded);
    await app.hint({ url: LIST, kind: "hls" });
    await app.request(LIST, { headers: TOKEN });
    expect(await app.download()).toMatchObject({ type: "download_success" });
  });

  it("uses the newest one", async () => {
    let valid = "Bearer t";
    const app = await connectApp(async (url, init) =>
      init?.headers?.get("authorization") === valid ? reply(200, url === LIST ? playlist() : "x".repeat(700)) : reply(401),
    );
    await app.request(LIST, { headers: TOKEN });
    valid = "Bearer t2";
    await app.request(LIST, { headers: { Authorization: valid } });
    expect(await app.download()).toMatchObject({ type: "download_success" });
  });

  it("asks for a reload once the sign-in is gone, which is not written anywhere", async () => {
    const app = await connectApp(guarded);
    await app.request(LIST, { headers: TOKEN });
    const stored = await app.gateway.storage.session.get("global_session_state");
    expect(JSON.stringify(stored)).toContain("play.m3u8");
    expect(JSON.stringify(stored)).not.toContain("Bearer");
    await app.restart();
    await app.hint({ url: LIST, kind: "hls" });
    expect((await app.download())?.details).toContain("Reload the page and try again");
    // The reload brings it back.
    await app.request(LIST, { headers: TOKEN });
    expect(await app.download()).toMatchObject({ type: "download_success" });
  });
});

describe("a stream whose parts live on other servers", () => {
  const LIST = "https://site.test/v.m3u8";

  /** Requests and header rules in the order they were made. */
  const run = async (hosts: readonly string[]) => {
    const log: string[] = [];
    const list = ["#EXTM3U", ...hosts.map((host) => `#EXTINF:4,\nhttps://${host}/s.ts`), "#EXT-X-ENDLIST"].join("\n");
    const app = await connectApp(async (url) => {
      if (url !== LIST) log.push(`get ${new URL(url).host}`);
      return reply(200, url === LIST ? list : "x".repeat(1200));
    });
    const update = app.gateway.network.updateSessionRules;
    app.gateway.network.updateSessionRules = async (options) => {
      for (const { condition } of (options.addRules ?? []) as DnrRule[]) {
        if ("regexFilter" in condition) log.push(`rule ${condition.regexFilter.replaceAll("\\", "")}`);
      }
      return update(options);
    };
    await app.request(LIST);
    // Finding out the quality has asked for a part already.
    log.length = 0;
    expect(await app.download()).toMatchObject({ type: "download_success" });
    return { app, log };
  };

  it("gives those the page's headers, too, before anything is asked of them", async () => {
    const { app, log } = await run(["a.cdn.test", "b.cdn.test"]);
    for (const host of ["a.cdn.test", "b.cdn.test"]) {
      const rule = log.findIndex((line) => line.startsWith("rule") && line.includes(host));
      expect(rule).toBeGreaterThanOrEqual(0);
      expect(rule).toBeLessThan(log.indexOf(`get ${host}`));
    }
    const rules = app.gateway.dnrAdds as DnrRule[];
    const forCdn = rules.find(({ condition }) => JSON.stringify(condition).includes("a\\\\.cdn"));
    expect(Object.fromEntries(forCdn?.action.requestHeaders.map(({ header, value }) => [header, value]) ?? [])).toEqual({
      referer: "https://site.test/",
      origin: "https://site.test",
      "sec-fetch-site": "cross-site",
    });
    // For the extension's own requests only, and only for the time of the download.
    expect(forCdn?.condition).toMatchObject({ tabIds: [-1], initiatorDomains: ["fake-extension-id"] });
    expect([...app.gateway.dnrRemovals].sort()).toEqual(rules.map(({ id }) => id).sort());
  });

  it("does not let a playlist use up all the rules there are", async () => {
    const { app } = await run(Array.from({ length: 300 }, (_, index) => `s${index}.test`));
    expect(app.gateway.dnrAdds.length).toBeLessThanOrEqual(52);
  });
});
