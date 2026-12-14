/**
 * Which plans are safe to relay through the page context?
 *
 * The relay path streams `plan.url` bytes straight into a staged file and returns that file as
 * the finished download. It cannot resolve playlists, merge `url_audio`, or convert containers,
 * so accepting anything beyond a single-source progressive plan silently saves the wrong bytes.
 */
import type { DownloadPlan } from "../core/types.js";
import { TransferStrategy } from "../core/types.js";

const RELAY_ELIGIBLE_STRATEGIES: ReadonlySet<string> = new Set([
  TransferStrategy.HttpAudioVideoOneSource,
  TransferStrategy.HttpAudioVideoOneSourceJsFetch,
  TransferStrategy.YoutubeAudioVideoOneSource,
]);

export function isPageRelayEligible(
  plan: Pick<DownloadPlan, "strategy" | "url_audio" | "output_format" | "extension">,
): boolean {
  if (!RELAY_ELIGIBLE_STRATEGIES.has(plan.strategy)) return false;
  if (plan.url_audio !== undefined) return false;
  if (plan.output_format !== undefined) return false;
  // An audio-only target needs extraction, which the raw relay staging cannot perform.
  if (plan.extension === "mp3") return false;
  return true;
}
