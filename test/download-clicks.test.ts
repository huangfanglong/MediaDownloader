/**
 * Every click on Download has to do something the user can see.
 *
 * Reported as: after refusing to save a finished file, the button did nothing any more. Its hash was
 * still listed as being downloaded, because the item had got another one in the meantime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userAbortReason, type DownloadPlan, type TransferOutcome } from "../src/core/types.js";
import { MediaDownloaderService } from "../src/extension/service-worker.js";
import type { WorkerClient } from "../src/extension/worker-client.js";
import { MSG, makeContentToServiceEnvelope } from "../src/protocol/messages.js";
import { createFakeGateway, flush, sniffDetails } from "./helpers/service-harness.js";
import { reply } from "./helpers/worker-harness.js";

const MANIFEST = "https://cdn.test/v.m3u8";
const PLAYLIST = "#EXTM3U\n#EXTINF:4,\n0.ts\n#EXTINF:4,\n1.ts\n#EXT-X-ENDLIST\n";

beforeEach(() => {
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A service whose downloads run until `refuse` ends them the way a refused save dialog does. */
async function setup() {
  /** The server refuses the extension's look at the playlist, as it does while it limits requests. */
  const server = { isLimited: false };
  const started: Array<{ plan: DownloadPlan; refuse: () => void }> = [];
  const gateway = createFakeGateway("https://site.test/watch", new Map());
  const service = new MediaDownloaderService({
    gateway,
    fetchImpl: async () => (server.isLimited ? reply(429) : reply(200, PLAYLIST)),
    workerClient: {
      ensureReady: async () => undefined,
      dispose: () => undefined,
      download: (plan: DownloadPlan) =>
        new Promise<TransferOutcome>((resolve) => {
          const outcome = { download_id: plan.download_id, aborted_no_partial: true, ending_reason: userAbortReason() };
          started.push({ plan, refuse: () => resolve(outcome) });
        }),
    } as unknown as WorkerClient,
  });
  await service.start();
  const detect = async (tabId = 7): Promise<string> => {
    await gateway.triggerResponseStarted(sniffDetails(MANIFEST, "application/vnd.apple.mpegurl", { tabId }));
    await flush();
    const hashes = [...service.getEngine().mediaForTab(tabId).keys()];
    expect(hashes).toHaveLength(1);
    return hashes[0] ?? "";
  };
  const click = async (hash: string, tabId = 7): Promise<void> => {
    void gateway.deliverToService(
      makeContentToServiceEnvelope(MSG.contentToService.DoDownload, { tab_id: tabId, media_hash: hash }),
    );
    for (let i = 0; i < 5; i += 1) await flush();
  };
  const session = () => service.getSession();
  const notices = () => [...session().notifications.values()].map(({ details }) => details);
  return { server, started, service, session, notices, detect, click };
}

describe("a click on Download", () => {
  it("works again after the item got its final hash during a download that was not saved", async () => {
    const { server, started, session, detect, click } = await setup();
    server.isLimited = true;
    const provisional = await detect();
    await click(provisional);
    expect(started).toHaveLength(1);

    server.isLimited = false;
    const final = await detect();
    expect(final).not.toBe(provisional);
    started[0]?.refuse();
    for (let i = 0; i < 5; i += 1) await flush();
    expect(session().downloading.size).toBe(0);

    // The page is opened again while the server still refuses, so the item is back to where it was.
    server.isLimited = true;
    expect(await detect(8)).toBe(provisional);
    await click(provisional, 8);
    expect(started).toHaveLength(2);
  });

  it("does not start the same media twice, also after its hash has changed", async () => {
    const { server, started, detect, click } = await setup();
    server.isLimited = true;
    await click(await detect());
    server.isLimited = false;
    await click(await detect());
    expect(started).toHaveLength(1);
  });

  it("finds the item by the hash it had when the panel drew its row", async () => {
    const { server, started, detect, click } = await setup();
    server.isLimited = true;
    const provisional = await detect();
    server.isLimited = false;
    await detect();
    await click(provisional);
    expect(started).toHaveLength(1);
  });

  it("does not mistake the former hash of a dismissed item for another one", async () => {
    const { server, started, service, notices, detect, click } = await setup();
    server.isLimited = true;
    const provisional = await detect();
    server.isLimited = false;
    service.getEngine().removeMedia(7, await detect());
    await click(provisional);
    expect(started).toHaveLength(0);
    expect(notices()).toHaveLength(1);
  });

  it("collects the page's details when they are missing", async () => {
    const { started, session, detect, click } = await setup();
    const hash = await detect();
    const entry = session().discovered.get(7);
    expect(entry?.meta).toBeDefined();
    if (entry !== undefined) delete entry.meta;
    await click(hash);
    expect(started).toHaveLength(1);
  });

  it("says so when the media is gone", async () => {
    const { started, notices, detect, click } = await setup();
    await detect();
    await click("hash_of_a_row_that_is_gone");
    expect(started).toHaveLength(0);
    expect(notices()).toEqual(["This media is no longer on the page. Reload the page and try again."]);
  });

  it("is possible again after a download that ended with an unexpected error", async () => {
    const { started, service, session, notices, detect, click } = await setup();
    const hash = await detect();
    const failing = vi
      .spyOn(service as unknown as { executeDownload(): Promise<never> }, "executeDownload")
      .mockRejectedValueOnce(new Error("boom"));
    await click(hash);
    expect(session().downloading.size).toBe(0);
    expect(notices()).toEqual(["boom"]);
    failing.mockRestore();
    await click(hash);
    expect(started).toHaveLength(1);
  });
});
