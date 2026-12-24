// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { encode } from "../src/protocol/serde.js";
import { REBUILD_MESSAGES } from "../src/protocol/rebuild-messages.js";

const row = {
  hash: "media_hash_1",
  type: "http_playlist",
  label: "clip.mp4",
  has_drm: false,
  variants: [{ index: 0, label: "MP4" }],
  sources: [{ value: "fmt", label: "FMT" }],
};

const snapshot = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  tab_id: 7,
  page_url: "https://site.test/watch",
  page_title: "Watch page",
  media: [row],
  downloading: [],
  notifications: [],
  ...overrides,
});

interface PanelHarness {
  listeners: Array<(message: unknown) => void>;
  executeScript: ReturnType<typeof vi.fn>;
  sent: unknown[];
  list: HTMLElement;
  title: HTMLElement;
}

/** Load the real panel script against a minimal stand-in for the Chrome runtime. */
async function bootPanel(): Promise<PanelHarness> {
  vi.useFakeTimers();
  vi.resetModules();
  document.body.innerHTML = `
    <ul id="media-list"></ul>
    <div id="empty"></div>
    <div id="status">
      <span id="status-label"></span><span id="status-detail"></span>
      <div id="status-track"><div id="status-fill"></div></div>
    </div>
    <div id="page-title"></div>
    <button id="cancel-button"></button>
  `;
  const listeners: Array<(message: unknown) => void> = [];
  const sent: unknown[] = [];
  const executeScript = vi.fn(async () => [] as Array<{ result?: unknown }>);
  (globalThis as never as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: async (message: unknown) => {
        sent.push(message);
        return undefined;
      },
      onMessage: { addListener: (listener: (message: unknown) => void) => listeners.push(listener) },
    },
    scripting: { executeScript },
  };
  await import("../src/extension/panel/panel.js");
  await vi.advanceTimersByTimeAsync(0);
  return {
    listeners,
    executeScript,
    sent,
    list: document.getElementById("media-list") as HTMLElement,
    title: document.getElementById("page-title") as HTMLElement,
  };
}

function deliver(panel: PanelHarness, data: Record<string, unknown>): void {
  for (const listener of panel.listeners) {
    listener({
      channel: Channel.FromServiceToContent,
      msg: { name: REBUILD_MESSAGES.SessionSnapshot, data: encode(data) },
    });
  }
}

describe("panel DOM boundary", () => {
  it("asks the service to warm the download worker as soon as the panel opens", async () => {
    const panel = await bootPanel();
    const prewarms = (): number =>
      panel.sent.filter(
        (message) =>
          (message as { msg?: { name?: string } })?.msg?.name === REBUILD_MESSAGES.PrewarmWorker,
      ).length;

    expect(prewarms()).toBe(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(prewarms()).toBe(1);
    vi.useRealTimers();
  });

  it("keeps the last good rows when a snapshot has an unexpected shape", async () => {
    const panel = await bootPanel();
    deliver(panel, snapshot());
    expect(panel.title.textContent).toBe("Watch page");
    expect(panel.list.children).toHaveLength(1);

    expect(() => deliver(panel, { media: "oops", downloading: [], notifications: [] })).not.toThrow();
    expect(panel.title.textContent).toBe("Watch page");
    expect(panel.list.children).toHaveLength(1);
    vi.useRealTimers();
  });

  it("renders page-supplied strings as text, never as markup", async () => {
    const panel = await bootPanel();
    deliver(
      panel,
      snapshot({
        page_title: "<b>bold</b>",
        media: [{ ...row, label: '<img src=x onerror="alert(1)">.mp4' }],
      }),
    );
    expect(panel.title.querySelector("b")).toBeNull();
    expect(panel.title.textContent).toBe("<b>bold</b>");
    expect(panel.list.querySelector("img")).toBeNull();
    expect(panel.list.querySelector(".media-label")?.textContent).toBe('<img src=x onerror="alert(1)">.mp4');
    vi.useRealTimers();
  });

  it("shows a determinate track when the snapshot includes a percentage", async () => {
    const panel = await bootPanel();
    deliver(
      panel,
      snapshot({ downloading: [{ download_id: "download_known", status: "downloading", percent: 42 }] }),
    );

    const track = document.getElementById("status-track") as HTMLElement;
    const fill = document.getElementById("status-fill") as HTMLElement;
    expect(track.hidden).toBe(false);
    expect(track.getAttribute("aria-valuenow")).toBe("42");
    expect(fill.style.width).toBe("42%");
    vi.useRealTimers();
  });

  it("keeps the progress track hidden while the transfer total is unknown", async () => {
    const panel = await bootPanel();
    deliver(panel, snapshot({ downloading: [{ download_id: "download_unknown", status: "downloading" }] }));

    expect((document.getElementById("status-track") as HTMLElement).hidden).toBe(true);
    vi.useRealTimers();
  });

  it("stops measuring page quality after a bounded number of attempts", async () => {
    const panel = await bootPanel();
    panel.executeScript.mockClear();
    for (let second = 0; second < 60; second += 2) {
      deliver(panel, snapshot());
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(panel.executeScript.mock.calls.length).toBeGreaterThan(0);
    expect(panel.executeScript.mock.calls.length).toBeLessThanOrEqual(3);
    const options = panel.executeScript.mock.calls[0]?.[0] as {
      target?: { tabId?: number; allFrames?: boolean };
      world?: string;
      func?: unknown;
    };
    expect(options.target?.tabId).toBe(7);
    expect(options.target?.allFrames).toBe(true);
    expect(options.world).toBe("MAIN");
    // self-contained probe function: it runs in the page, not in the panel
    expect(typeof options.func).toBe("function");
    vi.useRealTimers();
  });

  it("turns a running download's button into Cancel and back when it finishes", async () => {
    const panel = await bootPanel();
    deliver(panel, snapshot());
    const button = panel.list.querySelector("button") as HTMLButtonElement;
    const sent = (name: string): unknown[] =>
      panel.sent
        .map((message) => (message as { msg?: { name?: string; data?: unknown } }).msg)
        .filter((msg) => msg?.name === name)
        .map((msg) => msg?.data);
    expect(button.textContent).toBe("Download");
    button.click();
    const running = [
      { download_id: "d1", status: "downloading", media_hash: row.hash, tab_id: 7 },
      { download_id: "other", status: "downloading", media_hash: "media_hash_2", tab_id: 7 },
    ];
    deliver(panel, snapshot({ downloading: running }));
    expect(button.textContent).toBe("Cancel");
    // The second click of a double click must not cancel what the first one started.
    button.click();
    expect(sent("abort_download")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_500);
    button.click();
    expect(sent("abort_download")).toEqual([{ download_id: "d1" }]);
    deliver(panel, snapshot({ downloading: [], notifications: [{ type: "download_success" }] }));
    expect(button.textContent).toBe("Download");
    button.click();
    expect(sent("do_download")).toHaveLength(2);
    vi.useRealTimers();
  });

  it("sends the current tab id when two tabs have the same media rows", async () => {
    const panel = await bootPanel();
    deliver(panel, snapshot({ tab_id: 7, page_url: "https://site.test/a" }));
    deliver(panel, snapshot({ tab_id: 9, page_url: "https://site.test/b" }));
    (panel.list.querySelector("button") as HTMLButtonElement).click();
    const download = panel.sent.find(
      (message) => (message as { msg?: { name?: string } })?.msg?.name === "do_download",
    ) as { msg: { data: { tab_id: number } } } | undefined;
    expect(download?.msg.data.tab_id).toBe(9);
    vi.useRealTimers();
  });

  it("does not replace a row while the mouse button is down on it, which would swallow the click", async () => {
    const panel = await bootPanel();
    deliver(panel, snapshot());
    const button = panel.list.querySelector<HTMLButtonElement>("button.media-download");
    const clicks = (): unknown[] =>
      panel.sent
        .map((message) => (message as { msg: { name: string; data: { media_hash?: string } } }).msg)
        .filter(({ name }) => name === MSG.contentToService.DoDownload)
        .map(({ data }) => data.media_hash);

    button?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    deliver(panel, snapshot({ media: [{ ...row, hash: "media_hash_2" }] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.list.querySelector("button.media-download")).toBe(button);
    button?.dispatchEvent(new Event("pointerup", { bubbles: true }));
    button?.click();
    expect(clicks()).toEqual(["media_hash_1"]);

    // Afterwards the new row is shown.
    await vi.advanceTimersByTimeAsync(0);
    const current = panel.list.querySelector<HTMLButtonElement>("button.media-download");
    expect(current?.dataset.mediaHash).toBe("media_hash_2");
  });
});
