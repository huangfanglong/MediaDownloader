import { afterEach, describe, expect, it, vi } from "vitest";
import { createStagedFile } from "../src/extension/staging.js";
import { createFakeOpfs } from "./helpers/transfer-fakes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("staged download blob", () => {
  it.each([
    ["clip.mp4", "video/mp4"],
    ["clip.m2ts", "video/mp2t"],
    ["clip.mkv", "video/x-matroska"],
  ])("sets a media MIME type before exposing %s", async (name, expectedType) => {
    let exposed: Blob | undefined;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (blob instanceof Blob) exposed = blob;
      return "blob:fake-download";
    });

    const staged = await createStagedFile(createFakeOpfs().root, name);
    await staged.append(new Uint8Array([0, 1, 2]));
    await staged.finish();

    expect(exposed?.type).toBe(expectedType);
  });

  it("waits for an in-flight write before closing and removing on abort", async () => {
    const events: string[] = [];
    let finishWrite!: () => void;
    let writeStarted!: () => void;
    const started = new Promise<void>((resolve) => { writeStarted = resolve; });
    const root = {
      getDirectoryHandle: async () => ({
        getFileHandleWithSyncAccess: async () => ({
          handle: {
            write: async () => {
              events.push("write-start");
              writeStarted();
              await new Promise<void>((resolve) => { finishWrite = resolve; });
              events.push("write-end");
              return { written: 1 };
            },
            close: async () => { events.push("close"); },
            truncate: async () => undefined,
          },
        }),
        getFileHandle: async () => ({ name: "clip.mp4", getFile: async () => new File([], "clip.mp4") }),
        removeEntry: async () => { events.push("remove"); },
      }),
    };
    const staged = await createStagedFile(root as never, "clip.mp4");
    const appending = staged.append(new Uint8Array([1]));
    await started;
    const aborting = staged.abort();
    await Promise.resolve();
    expect(events).toEqual(["write-start"]);
    finishWrite();
    await aborting;
    await appending;
    expect(events).toEqual(["write-start", "write-end", "close", "remove"]);
  });
});
