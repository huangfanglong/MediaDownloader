// @vitest-environment jsdom
/**
 * What belongs to the page a tab shows. The browser reports a new page and a new address of the same
 * page alike. Media used to be forgotten either way: a jump to the comments emptied the panel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installContentBridge } from "../src/extension/content-script.js";
import { REBUILD_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { TAB, connectApp } from "./helpers/connected-app.js";
import { flush } from "./helpers/service-harness.js";
import { reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const MASTER = "https://cdn.test/master.m3u8";
/** Its address does not tell that it is a playlist, so only the network can report it. */
const PLAIN = "https://site.test/api/stream/7";
const media = ["#EXTM3U", "#EXTINF:4,", "0.ts", "#EXT-X-ENDLIST"].join("\n");
const master = [1080, 720].map((h) => `#EXT-X-STREAM-INF:BANDWIDTH=${h}000,RESOLUTION=${h * 2}x${h}\n${h}.m3u8`);

async function open() {
  const asked: string[] = [];
  const app = await connectApp(async (url) => {
    asked.push(url);
    return reply(200, url.endsWith("/master.m3u8") ? ["#EXTM3U", ...master].join("\n") : media);
  });
  await app.request(PLAIN);
  await app.request(MASTER);
  asked.length = 0;
  const goTo = async (url: string): Promise<void> => {
    app.gateway.triggerTabUpdated(TAB, { url });
    for (let turn = 0; turn < 5; turn += 1) await flush();
  };
  /** Address and number of qualities of every row. */
  const rows = (): string[] =>
    app.media().map((item) => `${(item.master_url ?? item.url ?? item.playlist?.[0]?.av?.video ?? "") as string} ${item.playlist?.length}`);
  return { app, asked, goTo, rows };
}

describe("a page that changes its address", () => {
  it("keeps its media after a jump to its comments", async () => {
    const { asked, goTo, rows } = await open();
    expect(rows()).toEqual([`${PLAIN} 1`, `${MASTER} 2`]);
    await goTo("https://site.test/watch#comments");
    expect(rows()).toEqual([`${PLAIN} 1`, `${MASTER} 2`]);
    expect(asked).toEqual([]);
  });

  it.each(["https://site.test/watch?t=90", "https://site.test/watch/7/my-film"])(
    "keeps its media when the address is only another one for the same page: %s",
    async (address) => {
      const { app, goTo, rows } = await open();
      await goTo(address);
      // The page reports again what it can still see, and its player goes on with what it knows.
      await app.hint({ url: MASTER, kind: "hls" }, address);
      await app.request("https://cdn.test/720.m3u8");
      await app.request(MASTER);
      expect(rows()).toEqual([`${PLAIN} 1`, `${MASTER} 2`]);
    },
  );

  it("shows the next video of a site that never loads a second page, and not the one before", async () => {
    const { app, goTo, rows } = await open();
    app.gateway.tabs.get = async (id) => ({ id, url: "https://site.test/watch/8", title: "Next" });
    app.gateway.scripting.executeInTab = async () => ({ title: "Next" }) as never;
    await goTo("https://site.test/watch/8");
    expect(rows()).toHaveLength(2);
    await app.request("https://cdn.test/8.mp4", { type: "video/mp4" });
    expect(rows()).toEqual(["https://cdn.test/8.mp4 1"]);
    expect(app.session().discovered.get(TAB)?.meta?.title).toBe("Next");
  });

  it("keeps what was reported again there when more is found", async () => {
    const { app, goTo, rows } = await open();
    await goTo("https://site.test/watch/8");
    await app.hint({ url: MASTER, kind: "hls" }, "https://site.test/watch/8");
    await app.request("https://cdn.test/8.mp4", { type: "video/mp4" });
    expect(rows()).toEqual([`${MASTER} 2`, "https://cdn.test/8.mp4 1"]);
  });

  it("still finds out the qualities of a playlist from another server", async () => {
    const { app, goTo, rows } = await open();
    await goTo("https://site.test/watch/8");
    // It was requested before the address changed, and the page reports it only now.
    app.gateway.triggerSendHeaders({ requestId: "x", url: "https://other.test/master.m3u8", tabId: TAB, frameId: 0, type: "xmlhttprequest", timeStamp: 1, requestHeaders: [] });
    await goTo("https://site.test/watch/8/slug");
    await app.hint({ url: "https://other.test/master.m3u8", kind: "hls" }, "https://site.test/watch/8/slug");
    expect(rows()).toEqual(["https://other.test/master.m3u8 2"]);
  });
});

describe("a tab that shows another page", () => {
  const opened = (at = Date.now()) => [REBUILD_MESSAGES.PageOpened, { at }] as const;

  it("forgets the media of the one before, also on the same site", async () => {
    const { app, goTo, rows } = await open();
    await flush();
    await goTo("https://site.test/other");
    await app.fromPage(...opened(Date.now() + 1), "https://site.test/other");
    expect(rows()).toEqual([]);
    expect(app.session().discovered.has(TAB)).toBe(false);
  });

  it("does so at once when it is another site, where the extension may not be able to look", async () => {
    const { goTo, rows } = await open();
    await goTo("https://elsewhere.test/");
    expect(rows()).toEqual([]);
  });

  it("keeps what the new page has requested in the meantime", async () => {
    const { app, goTo, rows } = await open();
    await goTo("https://site.test/other");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const at = Date.now();
    await app.request("https://cdn.test/new.mp4", { type: "video/mp4" });
    await app.fromPage(...opened(at), "https://site.test/other");
    expect(rows()).toEqual(["https://cdn.test/new.mp4 1"]);
  });

  it("is not what a frame says about itself", async () => {
    const { app, rows } = await open();
    await app.gateway.deliverToService(
      { msg: { name: REBUILD_MESSAGES.PageOpened, data: { at: Date.now() + 1 } }, channel: 0 },
      { tab: { id: TAB }, frameId: 3 },
    );
    expect(rows()).toHaveLength(2);
  });
});

describe("the script in a page", () => {
  /** Names of the messages it sends when it starts in a document that is in `state`. */
  const start = (state: DocumentReadyState) => {
    vi.spyOn(document, "readyState", "get").mockReturnValue(state);
    const sent: string[] = [];
    const channel = { addEventListener: () => undefined, removeEventListener: () => undefined, postMessage: () => undefined };
    const dispose = installContentBridge(
      {
        id: "extension",
        sendMessage: async ({ msg }: { msg: { name: string } }) => void sent.push(msg.name),
        onMessage: { addListener: () => undefined, removeListener: () => undefined },
      } as never,
      location.href,
      channel as never,
    );
    return { sent, dispose };
  };

  it("announces a page that is loading, and not one it was put into later", () => {
    const loading = start("loading");
    const complete = start("complete");
    expect([loading.sent, complete.sent]).toEqual([[REBUILD_MESSAGES.PageOpened], []]);
    loading.dispose();
    complete.dispose();
  });

  it("announces a page that the browser brings back", () => {
    const { sent, dispose } = start("complete");
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(sent).toEqual([]);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(sent).toEqual([REBUILD_MESSAGES.PageOpened]);
    dispose();
  });
});
