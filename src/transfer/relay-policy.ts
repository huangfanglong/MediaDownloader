/**
 * Which files may somebody else fetch for the download worker?
 *
 * Some servers only answer the page or the service worker. Those read `plan.url` from start to end and
 * pass the bytes on. The worker then goes on as if it had fetched the file itself, so it can be saved
 * in any format. A playlist or a separate audio track would take requests of their own.
 */
import type { DownloadPlan } from "../core/types.js";
import { TransferStrategy } from "../core/types.js";

/** Told when the page that has to fetch the media is closed or shows something else. */
export const PAGE_GONE = "The page has to stay open for this download";

const RELAY_ELIGIBLE_STRATEGIES: ReadonlySet<string> = new Set([
  TransferStrategy.HttpAudioVideoOneSource,
  TransferStrategy.HttpAudioVideoOneSourceJsFetch,
  TransferStrategy.HttpStripAudioJsFetch,
  TransferStrategy.YoutubeAudioVideoOneSource,
  TransferStrategy.YoutubeAudioOnly,
]);

export const isPageRelayEligible = (plan: Pick<DownloadPlan, "strategy" | "url_audio">): boolean =>
  RELAY_ELIGIBLE_STRATEGIES.has(plan.strategy) && plan.url_audio === undefined;
