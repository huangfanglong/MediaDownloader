// @vitest-environment jsdom
/**
 * The settings section and the status bar of the real panel page.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Channel } from "../src/protocol/channels.js";
import { MSG } from "../src/protocol/messages.js";
import { REBUILD_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { encode } from "../src/protocol/serde.js";
import { createDefaultSettings, type PersistentSettings } from "../src/settings/local.js";
import { panelSettings } from "../src/extension/panel-snapshot.js";

const PAGE = readFileSync("src/extension/panel/panel.html", "utf8");

afterEach(() => {
  vi.useRealTimers();
});

const element = <Element extends HTMLElement>(id: string): Element => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`panel.html has no #${id}`);
  return found as Element;
};

async function openPanel() {
  vi.useFakeTimers();
  vi.resetModules();
  document.documentElement.innerHTML = PAGE;
  const listeners: Array<(message: unknown) => void> = [];
  const messages: Array<{ msg: { name: string; data: unknown } }> = [];
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      sendMessage: async (message: never) => void messages.push(message),
      onMessage: { addListener: (listener: (message: unknown) => void) => listeners.push(listener) },
    },
  };
  await import("../src/extension/panel/panel.js");
  const show = (settings: Partial<PersistentSettings> = {}, snapshot: Record<string, unknown> = {}): void => {
    const data = encode({
      tab_id: 7,
      media: [],
      downloading: [],
      notifications: [],
      settings: panelSettings({ ...createDefaultSettings(), ...settings }),
      ...snapshot,
    });
    for (const listener of listeners) {
      listener({ channel: Channel.FromServiceToContent, msg: { name: REBUILD_MESSAGES.SessionSnapshot, data } });
    }
  };
  /** Commands sent since the last call, without the regular polls. */
  const commands = (): Array<[string, unknown]> =>
    messages
      .splice(0)
      .filter(({ msg }) => msg.name !== REBUILD_MESSAGES.RequestSession && msg.name !== REBUILD_MESSAGES.PrewarmWorker)
      .map(({ msg }) => [msg.name, msg.data]);
  const enter = (id: string, value: string | boolean): void => {
    const control = element<HTMLInputElement>(id);
    if (typeof value === "boolean") control.checked = value;
    else control.value = value;
    control.dispatchEvent(new Event("change"));
  };
  return { show, commands, enter };
}

describe("panel settings", () => {
  it("shows what is stored", async () => {
    const panel = await openPanel();
    panel.show({
      preferred_quality: 720,
      preferred_av_muxer: "mkv",
      download_directory: "Clips/",
      max_concurrent_downloads: 3,
      preferred_audio_strategy: "user_language",
      preferred_audio_languages: new Set(["de", "en"]),
      use_context_menu: false,
    });
    const values = Object.fromEntries(
      ["quality", "container", "folder", "parallel", "audio", "languages"].map((name) => [
        name,
        element<HTMLInputElement>(`set-${name}`).value,
      ]),
    );
    expect(values).toEqual({
      quality: "720",
      container: "mkv",
      folder: "Clips",
      parallel: "3",
      audio: "user_language",
      languages: "de, en",
    });
    expect(element("set-languages-row").hidden).toBe(false);
    expect(element<HTMLInputElement>("set-menu").checked).toBe(false);
    expect(element<HTMLInputElement>("set-notify").checked).toBe(true);
    // Opening the section is up to the user.
    expect(element("settings").hidden).toBe(true);
    element("settings-toggle").click();
    expect(element("settings").hidden).toBe(false);
  });

  it("sends one command per change", async () => {
    const panel = await openPanel();
    panel.show();
    panel.commands();
    const cases: Array<[string, string | boolean, unknown]> = [
      ["set-quality", "1080", { preferred_quality: 1080 }],
      ["set-quality", "", { preferred_quality: null }],
      ["set-container", "mkv", { always_download_as_mkv: true }],
      ["set-folder", "Media\\Clips", { download_directory: "Media/Clips" }],
      ["set-parallel", "2", { max_concurrent_downloads: 2 }],
      ["set-audio", "user_language", { preferred_audio_strategy: "user_language" }],
      ["set-languages", "de; en-GB", { preferred_audio_languages: ["de", "en-GB"] }],
      ["set-youtube-throttle", false, { youtube_throttle: false }],
      ["set-notify", false, { show_desktop_notifications: false }],
      ["set-notify-private", true, { show_desktop_notifications_private: true }],
      ["set-menu", false, { use_context_menu: false }],
    ];
    for (const [id, value, payload] of cases) {
      panel.enter(id, value);
      expect(panel.commands(), id).toEqual([[MSG.contentToService.MutSettings, payload]]);
    }
  });

  it("explains a folder the service would refuse instead of sending it", async () => {
    const panel = await openPanel();
    panel.show({ download_directory: "Clips/" });
    panel.commands();
    panel.enter("set-folder", "C:/Users");
    expect(panel.commands()).toEqual([]);
    expect(element("set-folder-error").hidden).toBe(false);
    // The text stays there to be corrected.
    panel.show({ download_directory: "Clips/" });
    expect(element<HTMLInputElement>("set-folder").value).toBe("C:/Users");
    panel.enter("set-folder", "Users");
    expect(element("set-folder-error").hidden).toBe(true);
  });

  it("checks naming rules and keeps an unsaved draft", async () => {
    const panel = await openPanel();
    panel.show();
    panel.commands();
    const rules = element<HTMLTextAreaElement>("set-naming");
    rules.value = "{ not json";
    element("set-naming-save").click();
    expect(panel.commands()).toEqual([]);
    expect(element("set-naming-error").textContent).toBe("Invalid syntax");
    panel.show();
    expect(rules.value).toBe("{ not json");

    // The example shown in the empty field has to be a valid one.
    rules.value = rules.placeholder;
    element("set-naming-save").click();
    expect(element("set-naming-error").textContent).toBe("");
    expect(panel.commands()).toEqual([[MSG.contentToService.UpdateSmartnaming, rules.placeholder]]);
  });
});

describe("panel rows and status", () => {
  const row = { hash: "h", type: "m3u8_playlist", label: "clip", has_drm: false };

  it("starts at the preferred quality and says that a stream is live", async () => {
    const panel = await openPanel();
    const variants = [{ index: 0, label: "4K" }, { index: 1, label: "1080p" }];
    panel.show({}, { media: [{ ...row, variants, preferred_variant: 1, liveNote: "Live stream: saves a part" }] });
    expect(document.querySelector<HTMLSelectElement>("select.media-quality")?.value).toBe("1");
    expect(document.querySelector(".media-note")?.textContent).toBe("Live stream: saves a part");
  });

  it.each([
    ["format", ".media-quality:not(:first-of-type)", "mkv", { output_format: "mkv", source: "fmt" }],
    ["source", ".media-source-select", "hls", { source: "hls" }],
  ])("keeps the preferred quality when the user only changes the %s", async (_name, selector, value, sent) => {
    const panel = await openPanel();
    const offer = (label: string): void =>
      panel.show({}, {
        media: [{
          ...row,
          label,
          variants: [{ index: 0, label: "4K" }, { index: 1, label: "1080p" }],
          preferred_variant: 1,
          sources: [{ value: "fmt", label: "FMT" }, { value: "hls", label: "HLS" }],
        }],
      });
    offer("clip");
    const control = document.querySelector<HTMLSelectElement>(selector) as HTMLSelectElement;
    control.value = value;
    control.dispatchEvent(new Event("change"));
    // The page gets a new title, so the row is built again.
    offer("clip, part 2");
    expect(document.querySelector<HTMLSelectElement>("select.media-quality")?.value).toBe("1");
    expect(document.querySelector<HTMLSelectElement>(selector)?.value).toBe(value);
    panel.commands();
    document.querySelector<HTMLButtonElement>("button.media-download")?.click();
    expect(panel.commands()).toEqual([
      [MSG.contentToService.DoDownload, { tab_id: 7, media_hash: "h", preferred_entry: 1, ...sent }],
    ]);
  });

  it("does not offer to cancel what another tab is downloading", async () => {
    const panel = await openPanel();
    const download = (download_id: string, tab_id: number): unknown => ({ download_id, status: "downloading", media_hash: "h", tab_id });
    const button = (): HTMLButtonElement => document.querySelector("button.media-download") as HTMLButtonElement;
    panel.show({}, { media: [row], downloading: [download("elsewhere", 3)] });
    expect([button().textContent, button().disabled]).toEqual(["Downloading", true]);
    expect(button().title).toBe("clip is being downloaded in another tab");
    panel.show({}, { media: [row], downloading: [download("elsewhere", 3), download("here", 7)] });
    expect([button().textContent, button().disabled]).toEqual(["Cancel", false]);
    panel.commands();
    button().click();
    expect(panel.commands()).toEqual([[MSG.contentToService.AbortDownload, { download_id: "here" }]]);
    panel.show({}, { media: [row] });
    expect([button().textContent, button().disabled, button().title]).toEqual(["Download", false, ""]);
  });

  it("marks an incomplete file as such until it is dismissed", async () => {
    const panel = await openPanel();
    panel.show({}, { notifications: [{ type: "download_incomplete", message: "clip.mp4: 2 of 90 parts could not be downloaded" }] });
    expect(element("status").dataset.tone).toBe("warning");
    expect(element("status-label").textContent).toBe("Saved, but parts are missing");
    expect(element("status-detail").textContent).toContain("2 of 90 parts");
    panel.commands();
    element("dismiss-button").click();
    expect(panel.commands()).toEqual([[MSG.contentToService.RmNotificationsAll, null]]);
    panel.show();
    expect(element("status-label").textContent).toBe("Ready");
    expect(element("dismiss-button").hidden).toBe(true);
  });

  it("offers to cancel everything only when there is more than one download", async () => {
    const panel = await openPanel();
    const download = (id: string): unknown => ({ download_id: id, status: "downloading", media_hash: id });
    panel.show({}, { downloading: [download("a")] });
    expect(element("cancel-button").textContent).toBe("Cancel");
    panel.show({}, { downloading: [download("a"), download("b")] });
    expect(element("cancel-button").textContent).toBe("Cancel all");
    panel.commands();
    element("cancel-button").click();
    expect(panel.commands()).toEqual([
      [MSG.contentToService.AbortDownload, { download_id: "a" }],
      [MSG.contentToService.AbortDownload, { download_id: "b" }],
    ]);
  });
});
