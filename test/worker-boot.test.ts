import { describe, expect, it } from "vitest";
import { bootDownloadWorker } from "../src/extension/download-worker.js";
import type { BroadcastChannelLike } from "../src/extension/gateways.js";
import type { OpfsRoot } from "../src/extension/staging.js";

describe("download worker boot", () => {
  it("announces readiness only after stale staging files have been purged", async () => {
    const events: string[] = [];
    let releaseKeys!: () => void;
    const keysGate = new Promise<void>((resolve) => { releaseKeys = resolve; });
    const files = new Set(["stale.mp4"]);
    const directory = {
      keys: async function* () {
        events.push("keys-start");
        for (const name of [...files]) {
          yield name;
          await keysGate;
          events.push(`yielded:${name}`);
        }
        events.push("keys-done");
      },
      removeEntry: async (name: string) => {
        files.delete(name);
        events.push(`removed:${name}`);
      },
      getFileHandle: async (name: string) => ({
        name,
        getFile: async () => new File([], name),
      }),
    };
    const root: OpfsRoot = {
      getDirectoryHandle: async () => directory as never,
    };
    const posted: string[] = [];
    const listeners: Array<(event: { data: unknown }) => void> = [];
    const channel: BroadcastChannelLike = {
      postMessage: (message) => {
        posted.push((message as { msg: { name: string } }).msg.name);
      },
      addEventListener: (_type, listener) => listeners.push(listener),
      removeEventListener: () => undefined,
      close: () => undefined,
    };
    const fakeFfmpeg = {
      run: async () => new Uint8Array(),
    };
    bootDownloadWorker(channel, { openRoot: async () => root, ffmpeg: fakeFfmpeg });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).not.toContain("is_ready_success");
    // A request arriving during purge must not be answered early.
    for (const listener of listeners) {
      listener({
        data: {
          channel: 2,
          msg: { name: "is_ready", data: null },
        },
      });
    }
    expect(posted.filter((name) => name === "is_ready_success")).toHaveLength(0);
    releaseKeys();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContain("removed:stale.mp4");
    expect(posted.at(-1)).toBe("is_ready_success");
    expect(events.indexOf("removed:stale.mp4")).toBeGreaterThan(events.indexOf("keys-done"));
  });
});
