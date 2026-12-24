/**
 * Panel commands that only change persistent settings.
 *
 * Kept apart from the service worker's message routing: each one is a pure step from the current
 * settings to the next, and the worker applies the consequences in one place.
 */
import { MSG } from "../protocol/messages.js";
import { decode } from "../protocol/serde.js";
import { loadSmartnaming } from "../naming/rules.js";
import {
  applySetDefaultAction,
  applySettingsMutation,
  type PersistentSettings,
  type SettingsMutationResult,
} from "../settings/local.js";

/** Payloads from extension pages arrive serde-tagged; accept plain values too. */
export function decodeMaybe(value: unknown): unknown {
  if (value && typeof value === "object" && "__serde_tag" in (value as Record<string, unknown>)) {
    return decode(value);
  }
  return value;
}

/** Apply a settings command; undefined when `name` is not one. */
export function applySettingsCommand(
  name: string | undefined,
  data: unknown,
  settings: PersistentSettings,
): SettingsMutationResult | undefined {
  const commands = MSG.contentToService;
  const unchanged: SettingsMutationResult = { state: settings, changed: false };
  const change = (patch: Partial<PersistentSettings>): SettingsMutationResult => ({
    state: { ...settings, ...patch },
    changed: true,
  });
  switch (name) {
    case commands.MutSettings:
      return applySettingsMutation(
        settings,
        decodeMaybe(data) as Parameters<typeof applySettingsMutation>[1],
      );
    case commands.SetDefaultAction:
      return data === null || typeof data !== "object"
        ? unchanged
        : applySetDefaultAction(settings, data as never);
    case commands.UpdateSmartnaming: {
      const source = typeof data === "string" && data.trim() !== "" ? data : null;
      return source === settings.smartnaming.source
        ? unchanged
        : change({ smartnaming: { source, compiled: loadSmartnaming(source) } });
    }
    case commands.TosAccepted:
      return change({ agreed_with_tos: true });
    case commands.RmCustomStrings:
      return change({ custom_strings: { addon: new Map(), web: new Map() } });
    case commands.UpdateCustomWebString:
    case commands.UpdateCustomAddonString: {
      const payload = data as { key?: unknown; value?: unknown } | null;
      if (typeof payload?.key !== "string" || typeof payload.value !== "string") return unchanged;
      const group = name === commands.UpdateCustomWebString ? "web" : "addon";
      const strings = new Map(settings.custom_strings[group]).set(payload.key, payload.value);
      return change({ custom_strings: { ...settings.custom_strings, [group]: strings } });
    }
    case commands.Redock: {
      const mode = (data as { mode?: unknown } | null)?.mode;
      return mode === "popup" || mode === "sidebar" || mode === "window"
        ? change({ dockmode: mode })
        : unchanged;
    }
    default:
      return undefined;
  }
}
