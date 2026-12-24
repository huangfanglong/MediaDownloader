/**
 * Hand a finished file to `chrome.downloads` and wait until the browser has settled it.
 */
import { otherFailureReason, type DownloadPlan, type EndingReason, type TransferOutcome } from "../core/types.js";
import { isErr, type Result } from "../core/option.js";
import {
  buildDownloadRequest,
  mapDownloadTerminalState,
  type DownloadTerminalState,
} from "../transfer/save.js";
import { PendingDownloadNames } from "./download-names.js";
import type { BrowserGateway, DownloadItem } from "./gateways.js";

/**
 * Liveness re-check for the save wait, not a deadline: a still-running browser download keeps
 * waiting forever; the ticks only catch removed items and SW-event loss.
 */
const SAVE_RECHECK_MS = 30 * 60 * 1000;

const extensionOf = (filename: string): string =>
  filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1) : "";

export class BrowserSaver {
  /** Exact names to re-assert for extension-originated blob downloads. */
  private readonly pendingNames = new PendingDownloadNames();
  /** Plans whose save is currently a browser-level download; the Cancel button stops it there. */
  private readonly active = new Map<string, number>();

  constructor(private readonly gateway: Pick<BrowserGateway, "downloads">) {}

  /**
   * Blob downloads from an extension page can be renamed by Chrome's filename determination
   * (the observed symptom was a video saved as .txt). Re-assert the exact composed name for our
   * own blob URLs; the mapping is populated immediately before downloads.download().
   */
  keepNames(): () => void {
    return this.gateway.downloads.onDeterminingFilename((item, suggest) => {
      const filename = this.pendingNames.resolve(item);
      if (filename === undefined) return;
      console.info("[media-downloader] filename hook", extensionOf(item.filename), "->", extensionOf(filename));
      suggest({ filename, conflictAction: "uniquify" });
    });
  }

  /** Stop the browser-level copy of a download, when the save has already been handed over. */
  cancel(downloadId: string): void {
    const browserId = this.active.get(downloadId);
    if (browserId !== undefined) void this.gateway.downloads.cancel(browserId).catch(() => undefined);
  }

  async save(
    plan: DownloadPlan,
    outcome: TransferOutcome,
    isCancelled: () => boolean,
  ): Promise<Result<{ path: string; browser_download_id: number }, EndingReason>> {
    // The worker may have produced a different container than planned (e.g. raw MPEG-TS when no
    // remuxer is available). Save under the extension actually produced.
    const filenamePlan: DownloadPlan =
      outcome.output_extension !== undefined ? { ...plan, extension: outcome.output_extension } : plan;
    const request = buildDownloadRequest({ blobUrl: outcome.internal_bloburl as string, plan: filenamePlan });
    this.pendingNames.addUrl(request.url, request.filename);
    console.info("[media-downloader] requested download extension", extensionOf(request.filename));
    let browserId: number;
    try {
      browserId = await this.gateway.downloads.download(request);
    } catch (error) {
      this.pendingNames.discardUrl(request.url);
      return { tag: "Err", error: otherFailureReason(String(error)) };
    }
    this.pendingNames.addId(browserId, request.filename, request.url);
    // Registered while the save runs so the panel's Cancel can reach the browser-level copy.
    this.active.set(plan.download_id, browserId);
    if (isCancelled()) {
      // Cancel landed between the download call and id registration: stop the browser copy now.
      await this.gateway.downloads.cancel(browserId).catch(() => undefined);
    }
    const terminal = await this.waitFor(browserId);
    this.active.delete(plan.download_id);
    const mapped = mapDownloadTerminalState(terminal);
    if (isErr(mapped)) return { tag: "Err", error: mapped.error };
    return {
      tag: "Ok",
      value: { path: mapped.value.path, browser_download_id: browserId },
    };
  }

  private waitFor(browserId: number): Promise<DownloadTerminalState> {
    return new Promise<DownloadTerminalState>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (state: DownloadTerminalState): void => {
        if (settled) return;
        settled = true;
        detach();
        if (timer !== undefined) clearTimeout(timer);
        resolve(state);
      };
      /** Settle only on a settled snapshot; a healthy copy keeps waiting . */
      const settleWith = (item: DownloadItem | undefined, interruptReason?: string): void => {
        if (item !== undefined && isSettledDownload(item)) finish(toTerminalState(item, interruptReason));
      };
      /** Search confirms the terminal transition the browser announced. */
      const detach = this.gateway.downloads.onChanged((delta) => {
        if (delta.id !== browserId) return;
        if (delta.state?.current !== "complete" && delta.state?.current !== "interrupted") return;
        const interruptReason = delta.error?.current;
        void this.gateway.downloads
          .search({ id: browserId })
          .then((items) => {
            // Already removed from the browser's list: there is nothing left to wait for.
            if (items[0] === undefined) finish({ ...toTerminalState(undefined), interruptReason });
            else settleWith(items[0], interruptReason);
          })
          .catch(() => undefined); // a lost confirming snapshot is not a state; the re-check decides
      });
      /**
       * The browser owns the save's duration: a still-running item may sit `in_progress` (paused,
       * slow copy, kept dialog) and must keep waiting, not fail. The re-check is liveness
       * insurance only — it settles when the item terminally settles, reports an item the user
       * removed, and re-arms on anything transient.
       */
      const recheck = (): void => {
        void this.gateway.downloads
          .search({ id: browserId })
          .then((items) => {
            if (settled) return;
            const item = items[0];
            if (item === undefined) {
              finish(toTerminalState(undefined)); // removed from the download manager
              return;
            }
            if (!isSettledDownload(item)) {
              timer = setTimeout(recheck, SAVE_RECHECK_MS);
              return;
            }
            finish(toTerminalState(item));
          })
          .catch(() => {
            if (settled) return;
            timer = setTimeout(recheck, SAVE_RECHECK_MS); // a transient API failure is not a state
          });
      };
      timer = setTimeout(recheck, SAVE_RECHECK_MS);
      void this.gateway.downloads
        .search({ id: browserId })
        .then((items) => settleWith(items[0]))
        .catch(() => undefined); // a failed initial probe is not a state; the re-check decides
    });
  }
}

function toTerminalState(
  item: (DownloadItem & { state: "complete" | "interrupted" }) | undefined,
  interruptReason?: string,
): DownloadTerminalState {
  if (!item) return { state: "interrupted" };
  return {
    state: item.state,
    ...(item.filename !== undefined ? { filename: item.filename } : {}),
    ...(item.error !== undefined ? { error: item.error } : {}),
    ...(interruptReason !== undefined ? { interruptReason } : {}),
  };
}

/** `in_progress` is movement, not settlement: waiters re-check instead of failing . */
function isSettledDownload(item: DownloadItem): item is DownloadItem & { state: "complete" | "interrupted" } {
  return item.state !== "in_progress";
}
