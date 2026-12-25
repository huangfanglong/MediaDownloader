import { describe, expect, it } from "vitest";
import type { DownloadPlan } from "../src/core/types.js";
import { isPageRelayEligible } from "../src/transfer/relay-policy.js";
import { DownloadWorker } from "../src/extension/download-worker.js";
import { Channel } from "../src/protocol/channels.js";
import type { BroadcastChannelLike } from "../src/extension/gateways.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { encode } from "../src/protocol/serde.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";

const basePlan: DownloadPlan = {
  download_id: "download_relay_policy",
  headers: new Headers(),
  good_basename: "relay",
  subdir: "",
  save_as: false,
  will_use_jsfetch: false,
  strategy: "http_audio_video_one_source",
  url: new URL("https://cdn.test/video.mp4"),
  carry_get_params: false,
  extension: "mp4",
  muxer: "mp4",
  is_youtube: false,
  throttle: false,
  cache: "default",
};

describe("page relay eligibility", () => {
  it("accepts a single file, also when only its sound is wanted", () => {
    expect(isPageRelayEligible(basePlan)).toBe(true);
    expect(isPageRelayEligible({ ...basePlan, strategy: "http_strip_audio_jsfetch" })).toBe(true);
    expect(isPageRelayEligible({ ...basePlan, strategy: "youtube_audio_only" })).toBe(true);
  });

  it("rejects playlists and separate tracks", () => {
    expect(isPageRelayEligible({ ...basePlan, strategy: "m3u8_audio_video_one_source" })).toBe(false);
    expect(isPageRelayEligible({ ...basePlan, strategy: "mpd_audio_video_one_source" })).toBe(false);
    expect(isPageRelayEligible({ ...basePlan, strategy: "http_audio_video_two_sources_jsfetch" })).toBe(false);
    expect(isPageRelayEligible({ ...basePlan, url_audio: new URL("https://cdn.test/audio.m4a") })).toBe(false);
  });
});

describe("worker relay plan gate", () => {
  it("rejects an HLS relay start instead of staging the playlist as media", async () => {
    const posted: Array<{ msg: { name: string; data: unknown } }> = [];
    const listeners: Array<(event: { data: unknown }) => void> = [];
    const channel: BroadcastChannelLike = {
      postMessage: (message) => posted.push(message as never),
      addEventListener: (_type, listener) => listeners.push(listener as never),
      removeEventListener: () => undefined,
      close: () => undefined,
    };
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({
      channel,
      fetchImpl: (async () => ({ status: 500, ok: false, body: null })) as never,
      openRoot: async () => opfs.root,
    });
    worker.start();
    const plan = { ...basePlan, strategy: "m3u8_audio_video_one_source" } as DownloadPlan;
    for (const listener of listeners) {
      listener({
        data: {
          msg: { name: RELAY_MESSAGES.WorkerRelayStart, data: { download_args: encode(plan) } },
          channel: Channel.FromServiceToWorker,
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    const error = posted.find((message) => message.msg.name === "download_error");
    expect(error?.msg.data).toMatchObject({ download_id: plan.download_id });
    expect(String((error?.msg.data as { error?: string }).error)).toContain("single-source progressive");
    expect(opfs.files.size).toBe(0);
  });

  it("rejects a relay whose staged bytes do not reach the declared total", async () => {
    const posted: Array<{ msg: { name: string; data: unknown } }> = [];
    const listeners: Array<(event: { data: unknown }) => void> = [];
    const channel: BroadcastChannelLike = {
      postMessage: (message) => posted.push(message as never),
      addEventListener: (_type, listener) => listeners.push(listener as never),
      removeEventListener: () => undefined,
      close: () => undefined,
    };
    const opfs = createFakeOpfs();
    const worker = new DownloadWorker({
      channel,
      fetchImpl: (async () => ({ status: 500, ok: false, body: null })) as never,
      openRoot: async () => opfs.root,
    });
    worker.start();
    const send = (name: string, data: unknown): void => {
      for (const listener of listeners) {
        listener({ data: { msg: { name, data }, channel: Channel.FromServiceToWorker } });
      }
    };
    send(RELAY_MESSAGES.WorkerRelayStart, { download_args: encode(basePlan) });
    send(RELAY_MESSAGES.WorkerRelayChunk, {
      download_id: basePlan.download_id,
      data: new Uint8Array(1100).fill(7),
      total_bytes: 2000,
    });
    send(RELAY_MESSAGES.WorkerRelayEnd, { download_id: basePlan.download_id });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const error = posted.find((message) => message.msg.name === "download_error");
    expect(error?.msg.data).toMatchObject({
      download_id: basePlan.download_id,
      error: "relayed response ended at 1100 of 2000 bytes",
    });
    expect(posted.some((message) => message.msg.name === "download_result")).toBe(false);
  });

  it("reports a relay start failure instead of leaving the transfer hanging", async () => {
    const posted: Array<{ msg: { name: string; data: unknown } }> = [];
    const listeners: Array<(event: { data: unknown }) => void> = [];
    const channel: BroadcastChannelLike = {
      postMessage: (message) => posted.push(message as never),
      addEventListener: (_type, listener) => listeners.push(listener as never),
      removeEventListener: () => undefined,
      close: () => undefined,
    };
    const worker = new DownloadWorker({
      channel,
      fetchImpl: (async () => ({ status: 500, ok: false, body: null })) as never,
      openRoot: async () => {
        throw new Error("opfs unavailable");
      },
    });
    worker.start();
    for (const listener of listeners) {
      listener({
        data: {
          msg: { name: RELAY_MESSAGES.WorkerRelayStart, data: { download_args: encode(basePlan) } },
          channel: Channel.FromServiceToWorker,
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    const error = posted.find((message) => message.msg.name === "download_error");
    expect(error?.msg.data).toMatchObject({
      download_id: basePlan.download_id,
      error: "Error: opfs unavailable",
    });
  });
});
