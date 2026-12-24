/**
 * Persistent local settings — the `global_persistent_state` half of the storage contract.
 *
 * Evidence: analysis/evidence/01-messaging-runtime.md E22/§2.6, E24, E30; original service worker
 * zod schema `b_` (pretty 20826-21035; bytes ~493k-501k), defaults `S_()` (pretty 21060-21105),
 * storage key `global_persistent_state` under `chrome.storage.local` (pretty 21106-21116) and the
 * whole-state writer `D_`/`Ib` + serde `ae` (pretty 21113-21116, 21203-21206).
 *
 * The state is written as ONE value, serde-encoded, and read back by every context (UI pages and
 * content scripts) directly from `chrome.storage.local` — no IPC for settings (E23).
 */

import type { DefaultAction } from "../core/types.js";
import { defaultSmartnaming, loadSmartnaming, validateDirectory, type CompiledSmartnaming } from "../naming/rules.js";
import {
  SETTINGS_MUTATION_KEYS,
  type AudioStrategy,
  type DiscoveredOrder,
  type DockMode,
  type FontSize,
  type MutSettingsPayload,
  type PopupSize,
  type PreviewMode,
  type SetDefaultActionPayload,
  type SettingsMutationKey,
  type UiTheme,
} from "../protocol/messages.js";
import { decode, encode } from "../protocol/serde.js";
import {
  behaviourHash,
  DEFAULT_RULESET,
  defaultBehaviours,
  RULESET_SCHEMA_VERSION,
  RULESET_REVISION,
  type GytScannerConfig,
  type RemoteNotificationLevel,
} from "./flags.js";

// ---------------------------------------------------------------------------
// Shape of the persistent state (`b_` zod schema without the licensing fields)
// ---------------------------------------------------------------------------

/** A finished download shown in the transient history / persistent history (E22 `M0`). */
export interface DownloadedRecord {
  downloaded_id: string;
  media_hash: string;
  path: string;
  browser_download_id: number;
  download_timestamp: number;
  origin_url: URL | null;
  origin_favicon_url: URL | null;
  has_drm: boolean;
  subdir?: string;
}

/** A notification pushed by the remote ruleset (`remote_notifications` map value, E22 `gb`). */
export interface RemoteNotification {
  type: "remote";
  title: string;
  details: string;
  url?: URL;
  level: RemoteNotificationLevel;
}

/** Remote behaviours as stored in the persistent state (flattened from the ruleset, E22). */
export interface RemoteBehaviours {
  advertize_premium: boolean;
  gyt_scanner: GytScannerConfig;
  websites: Map<string, Set<string>>;
}

/** User-editable smart-naming strings (shortcuts for custom text replacements, E22). */
export interface CustomStrings {
  addon: Map<string, string>;
  web: Map<string, string>;
}

/** Compiled smart-naming rules as persisted (raw source + compiled form, E22). */
export interface SmartnamingSetting {
  source: string | null;
  compiled: CompiledSmartnaming;
}

/**
 * Local persistent settings/state.
 *
 * Deliberately excluded (marked premium/licensing in the evidence): `jwt` (entitlement token,
 * endpoint `/v2/entitlements/*`), all activation/subscription state, and `lsd`'s licensing use.
 * `lsd` itself is kept because the download flow writes it as a timestamp (E22/§3.1).
 */
export interface PersistentSettings {
  version: number;
  default_action: DefaultAction;
  default_action_per_hostname: Map<string, DefaultAction>;
  downloaded: Map<string, DownloadedRecord>;
  /** Last-successful-download timestamp used by gating logic (default `1710169438e3`). */
  lsd: number;
  hide_nomedia_box: boolean;
  dont_ask_for_user_review: boolean;
  agreed_with_tos: boolean;
  /**
   * Persisted for schema parity (E22). The rebuild opens the panel popup and does not apply dock
   * placement (no `action.setPopup`/`sidePanel` bootstrap yet), so changing this setting has no
   * visible effect; the shipped branch table (`$b`/`K0`, E32) was removed with the unused module
   * instead of keeping a tested-but-unwired copy.
   */
  dockmode: DockMode;
  download_directory: string;
  youtube_throttle: boolean;
  preferred_audio_strategy: AudioStrategy;
  preferred_audio_languages: Set<string>;
  max_concurrent_downloads: number;
  show_desktop_notifications: boolean;
  show_desktop_notifications_private: boolean;
  history_days: number;
  show_transient_history: boolean;
  ui_theme: UiTheme;
  use_context_menu: boolean;
  preferred_quality: number | null;
  preferred_av_muxer: "mp4" | "mkv";
  popup_size: PopupSize;
  font_size: FontSize;
  preferred_discovered_media_order: DiscoveredOrder;
  successful_downloads_count: number;
  smartnaming: SmartnamingSetting;
  preview_mode: PreviewMode;
  last_migration_request: number;
  custom_strings: CustomStrings;
  remote_ruleset_revision: string;
  remote_notifications: Map<string, RemoteNotification>;
  remote_behaviours: RemoteBehaviours;
  /** Remote experiment flags: `experiment_hash_<cyrb53(name)>` → enabled (E21). */
  experiments: Record<string, boolean>;
  ruleset_last_refresh_ms: number;
  subtitle_languages: Set<string>;
}

/** 2: `preferred_quality` became a choice the user can make (see {@link createDefaultSettings}). */
const SETTINGS_VERSION = 2;

/** Deep copy of the scanner config so callers can never mutate the shared default. */
function cloneGytScanner(config: GytScannerConfig): GytScannerConfig {
  return {
    ...(config.player_id !== undefined ? { player_id: config.player_id } : {}),
    media_scan_configuration: config.media_scan_configuration.map((entry) => ({ ...entry })),
  };
}

/**
 * Proven defaults from `S_()` (pretty 21060-21105). Two defaults are platform-computed in the
 * original and were not recovered; they are marked `TODO evidence` and use the safest value:
 * `download_directory` (`rr`, OS-dependent) and the language sets (`Bs()`).
 */
export function createDefaultSettings(): PersistentSettings {
  return {
    version: SETTINGS_VERSION,
    default_action: "download",
    default_action_per_hostname: new Map<string, DefaultAction>(),
    downloaded: new Map<string, DownloadedRecord>(),
    lsd: 1710169438000,
    hide_nomedia_box: true,
    dont_ask_for_user_review: false,
    agreed_with_tos: false,
    dockmode: "popup",
    // TODO evidence: original default is `rr` (platform-dependent directory). "" = OS default
    // downloads root, which is the documented behaviour for an empty subdirectory.
    download_directory: "",
    youtube_throttle: true,
    preferred_audio_strategy: "original",
    // TODO evidence: original default is `Bs()` (platform/navigator-language dependent); an empty
    // set makes "user_language" fall back to the original track, the safest behaviour.
    preferred_audio_languages: new Set<string>(),
    max_concurrent_downloads: 6,
    show_desktop_notifications: true,
    show_desktop_notifications_private: false,
    history_days: 0,
    show_transient_history: true,
    ui_theme: "system",
    use_context_menu: true,
    // The shipped default is 1080. No version before 2 had a way to change it, while the panel always
    // offered the best rendition first; `null` (best available) keeps that now that it is wired up.
    preferred_quality: null,
    preferred_av_muxer: "mp4",
    popup_size: "medium",
    font_size: "default",
    preferred_discovered_media_order: "SMART",
    successful_downloads_count: 0,
    smartnaming: { source: null, compiled: defaultSmartnaming() },
    preview_mode: "video",
    last_migration_request: 0,
    custom_strings: { addon: new Map<string, string>(), web: new Map<string, string>() },
    remote_ruleset_revision: RULESET_REVISION,
    remote_notifications: new Map<string, RemoteNotification>(),
    remote_behaviours: {
      advertize_premium: DEFAULT_RULESET.behaviours.advertize_premium,
      gyt_scanner: cloneGytScanner(DEFAULT_RULESET.behaviours.gyt_scanner),
      websites: defaultBehaviours(DEFAULT_RULESET).websites,
    },
    experiments: { ...DEFAULT_RULESET.experiments },
    ruleset_last_refresh_ms: 0,
    // TODO evidence: same unresolved `Bs()` default as preferred_audio_languages.
    subtitle_languages: new Set<string>(),
  };
}

/**
 * Convenience immutable snapshot of the defaults. Mutable consumers should call
 * {@link createDefaultSettings} so they get their own Map/Set instances.
 */
export const DEFAULT_SETTINGS: PersistentSettings = createDefaultSettings();

export interface RemoteRulesetUpdate {
  remote_behaviours: RemoteBehaviours;
  remote_notifications: Map<string, RemoteNotification>;
  experiments: Record<string, boolean>;
  revision: string;
}

/**
 * The one flag a downloaded file may not set: it stops detection on the listed sites. The ruleset
 * comes from a server this project does not run, which may tune site quirks but must not be able to
 * switch the extension off. The embedded list stays in charge of it.
 */
const LOCAL_ONLY_BEHAVIOUR = behaviourHash("BLOCK_MEDIA_DETECTION");

/** Validate a downloaded ruleset and merge its website lists over the embedded defaults. */
export function parseRemoteRuleset(raw: unknown): RemoteRulesetUpdate | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (
    source.schema_version !== undefined &&
    source.schema_version !== RULESET_SCHEMA_VERSION
  ) {
    return undefined;
  }
  const behavioursSource =
    source.behaviours !== null && typeof source.behaviours === "object"
      ? (source.behaviours as Record<string, unknown>)
      : {};
  const defaults = defaultBehaviours();
  const websites = new Map<string, Set<string>>();
  for (const [flag, domains] of defaults.websites) websites.set(flag, new Set(domains));
  if (Array.isArray(behavioursSource.websites)) {
    for (const entry of behavioursSource.websites) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as { behaviour_hash?: unknown; domain_hash_set?: unknown };
      if (typeof record.behaviour_hash !== "string" || !Array.isArray(record.domain_hash_set)) {
        continue;
      }
      if (record.behaviour_hash === LOCAL_ONLY_BEHAVIOUR) continue;
      websites.set(
        record.behaviour_hash,
        new Set(record.domain_hash_set.filter((value): value is string => typeof value === "string")),
      );
    }
  }
  const experiments: Record<string, boolean> = { ...DEFAULT_RULESET.experiments };
  if (source.experiments !== null && typeof source.experiments === "object" && !Array.isArray(source.experiments)) {
    for (const [key, enabled] of Object.entries(source.experiments as Record<string, unknown>)) {
      if (typeof enabled === "boolean") experiments[key] = enabled;
    }
  }
  const notifications = new Map<string, RemoteNotification>();
  if (Array.isArray(source.remote_notifications)) {
    let index = 0;
    for (const entry of source.remote_notifications) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.title !== "string" || typeof record.description !== "string") continue;
      if (record.level !== "ERROR" && record.level !== "WARN" && record.level !== "HAPPY") continue;
      let url: URL | undefined;
      if (typeof record.link_to === "string") {
        try {
          const parsed = new URL(record.link_to);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") url = parsed;
        } catch {
          url = undefined;
        }
      }
      notifications.set(`remote_${index}`, {
        type: "remote",
        title: record.title,
        details: record.description,
        level: record.level,
        ...(url === undefined ? {} : { url }),
      });
      index += 1;
    }
  }
  return {
    remote_behaviours: {
      advertize_premium:
        typeof behavioursSource.advertize_premium === "boolean"
          ? behavioursSource.advertize_premium
          : DEFAULT_RULESET.behaviours.advertize_premium,
      gyt_scanner:
        behavioursSource.gyt_scanner !== null &&
        typeof behavioursSource.gyt_scanner === "object"
          ? (behavioursSource.gyt_scanner as GytScannerConfig)
          : DEFAULT_RULESET.behaviours.gyt_scanner,
      websites,
    },
    remote_notifications: notifications,
    experiments,
    revision:
      typeof source.rules_revision === "string"
        ? source.rules_revision
        : RULESET_REVISION,
  };
}

export function applyRemoteRuleset(
  state: PersistentSettings,
  update: RemoteRulesetUpdate,
  now: number,
): PersistentSettings {
  return {
    ...state,
    remote_behaviours: update.remote_behaviours,
    remote_notifications: update.remote_notifications,
    experiments: { ...state.experiments, ...update.experiments },
    remote_ruleset_revision: update.revision,
    ruleset_last_refresh_ms: now,
  };
}

/** Apply the retention window to stored history. Zero disables persistent history. */
export function pruneDownloadHistory(state: PersistentSettings, now: number): boolean {
  if (!Number.isFinite(state.history_days) || state.history_days <= 0) {
    const changed = state.downloaded.size > 0;
    state.downloaded.clear();
    return changed;
  }
  const cutoff = now - state.history_days * 86_400_000;
  let changed = false;
  for (const [id, record] of state.downloaded) {
    if (
      record !== null &&
      typeof record === "object" &&
      Number.isFinite(record.download_timestamp) &&
      record.download_timestamp >= cutoff
    ) {
      continue;
    }
    state.downloaded.delete(id);
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Host canonicalisation
// ---------------------------------------------------------------------------

/** Runtime mirror of the `DefaultAction` union: stored state and wire payloads are untrusted. */
const DEFAULT_ACTION_VALUES: readonly DefaultAction[] = ["download", "download_as", "download_audio", "copy"];

function isDefaultAction(value: unknown): value is DefaultAction {
  return typeof value === "string" && (DEFAULT_ACTION_VALUES as readonly string[]).includes(value);
}

/**
 * Canonical key for a per-host preference.
 *
 * Lookups compare against `URL.hostname`, which is lowercase, punycoded and carries no port or
 * trailing dot. A key stored in any other form could never match a page, so writes, restores and
 * lookups all go through this one normaliser.
 */
export function normalizeHostname(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `http://${trimmed.replace(/^\/+/u, "")}`;
  try {
    const hostname = new URL(candidate).hostname.replace(/\.+$/u, "");
    return hostname.length === 0 ? undefined : hostname;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// `mut-settings` mutations (channel 1; E22/§3.7). 19 keys proven — strict superset of the
// brief's 18 (the shipped `else if` chain has 19 branches, pretty 23076-23142).
// ---------------------------------------------------------------------------

export interface SettingsMutationResult {
  state: PersistentSettings;
  changed: boolean;
}

export function isSettingsMutationKey(value: string): value is SettingsMutationKey {
  return (SETTINGS_MUTATION_KEYS as readonly string[]).includes(value);
}

function setEquals<Value>(left: ReadonlySet<Value>, right: ReadonlySet<Value>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

const unchanged = (state: PersistentSettings): SettingsMutationResult => ({ state, changed: false });

/**
 * Apply one `mut-settings` message to the persistent state, mirroring the shipped guards:
 *  - scalar/string/enum fields: write only when the value differs;
 *  - `preferred_audio_languages` / `subtitles_language`: empty arrays are ignored (guard
 *    `s.size > 0`), otherwise applied only when the resulting set differs;
 *  - `always_download_as_mkv`: maps to `preferred_av_muxer` (`true` → "mkv", `false` → "mp4").
 *    The shipped branch writes unconditionally; `changed` reports the effective difference
 *    (the write itself is idempotent, so observable parity is unchanged).
 *  - unknown keys (possible with untyped wire data): no-op, like the shipped final `else a.data;`.
 *
 * Queue-side effects of `max_concurrent_downloads` / `youtube_throttle` are the shell's job (E22).
 */
export function applySettingsMutation(
  state: PersistentSettings,
  mutation: MutSettingsPayload,
): SettingsMutationResult {
  if (mutation === null || typeof mutation !== "object") return unchanged(state);
  if ("preferred_audio_strategy" in mutation) {
    if (mutation.preferred_audio_strategy !== "original" && mutation.preferred_audio_strategy !== "user_language") {
      return unchanged(state);
    }
    if (state.preferred_audio_strategy === mutation.preferred_audio_strategy) return unchanged(state);
    return { state: { ...state, preferred_audio_strategy: mutation.preferred_audio_strategy }, changed: true };
  }
  if ("preferred_audio_languages" in mutation) {
    if (
      !Array.isArray(mutation.preferred_audio_languages) ||
      !mutation.preferred_audio_languages.every((value) => typeof value === "string")
    ) {
      return unchanged(state);
    }
    const next = new Set(mutation.preferred_audio_languages);
    if (next.size === 0) return unchanged(state);
    if (setEquals(next, state.preferred_audio_languages)) return unchanged(state);
    return { state: { ...state, preferred_audio_languages: next }, changed: true };
  }
  if ("hide_nomedia_box" in mutation) {
    if (typeof mutation.hide_nomedia_box !== "boolean") return unchanged(state);
    if (state.hide_nomedia_box === mutation.hide_nomedia_box) return unchanged(state);
    return { state: { ...state, hide_nomedia_box: mutation.hide_nomedia_box }, changed: true };
  }
  if ("max_concurrent_downloads" in mutation) {
    if (
      !Number.isInteger(mutation.max_concurrent_downloads) ||
      mutation.max_concurrent_downloads < 1
    ) {
      return unchanged(state);
    }
    if (state.max_concurrent_downloads === mutation.max_concurrent_downloads) return unchanged(state);
    return {
      state: { ...state, max_concurrent_downloads: mutation.max_concurrent_downloads },
      changed: true,
    };
  }
  if ("show_desktop_notifications" in mutation) {
    if (typeof mutation.show_desktop_notifications !== "boolean") return unchanged(state);
    if (state.show_desktop_notifications === mutation.show_desktop_notifications) return unchanged(state);
    return {
      state: { ...state, show_desktop_notifications: mutation.show_desktop_notifications },
      changed: true,
    };
  }
  if ("preferred_quality" in mutation) {
    if (
      mutation.preferred_quality !== null &&
      (typeof mutation.preferred_quality !== "number" ||
        !Number.isFinite(mutation.preferred_quality) ||
        mutation.preferred_quality < 0)
    ) {
      return unchanged(state);
    }
    if (state.preferred_quality === mutation.preferred_quality) return unchanged(state);
    return { state: { ...state, preferred_quality: mutation.preferred_quality }, changed: true };
  }
  if ("always_download_as_mkv" in mutation) {
    if (typeof mutation.always_download_as_mkv !== "boolean") return unchanged(state);
    const muxer = mutation.always_download_as_mkv ? "mkv" : "mp4";
    if (state.preferred_av_muxer === muxer) return unchanged(state);
    return { state: { ...state, preferred_av_muxer: muxer }, changed: true };
  }
  if ("preview_mode" in mutation) {
    if (!["none", "image", "video"].includes(mutation.preview_mode)) return unchanged(state);
    if (state.preview_mode === mutation.preview_mode) return unchanged(state);
    return { state: { ...state, preview_mode: mutation.preview_mode }, changed: true };
  }
  if ("show_desktop_notifications_private" in mutation) {
    if (typeof mutation.show_desktop_notifications_private !== "boolean") return unchanged(state);
    if (state.show_desktop_notifications_private === mutation.show_desktop_notifications_private) {
      return unchanged(state);
    }
    return {
      state: { ...state, show_desktop_notifications_private: mutation.show_desktop_notifications_private },
      changed: true,
    };
  }
  if ("show_transient_history" in mutation) {
    if (typeof mutation.show_transient_history !== "boolean") return unchanged(state);
    if (state.show_transient_history === mutation.show_transient_history) return unchanged(state);
    return {
      state: { ...state, show_transient_history: mutation.show_transient_history },
      changed: true,
    };
  }
  if ("history_days" in mutation) {
    if (!Number.isInteger(mutation.history_days) || mutation.history_days < 0) return unchanged(state);
    if (state.history_days === mutation.history_days) return unchanged(state);
    return { state: { ...state, history_days: mutation.history_days }, changed: true };
  }
  if ("ui_theme" in mutation) {
    if (!["system", "light", "dark"].includes(mutation.ui_theme)) return unchanged(state);
    if (state.ui_theme === mutation.ui_theme) return unchanged(state);
    return { state: { ...state, ui_theme: mutation.ui_theme }, changed: true };
  }
  if ("popup_size" in mutation) {
    if (!["big", "medium", "small"].includes(mutation.popup_size)) return unchanged(state);
    if (state.popup_size === mutation.popup_size) return unchanged(state);
    return { state: { ...state, popup_size: mutation.popup_size }, changed: true };
  }
  if ("font_size" in mutation) {
    if (!["verylarge", "large", "default"].includes(mutation.font_size)) return unchanged(state);
    if (state.font_size === mutation.font_size) return unchanged(state);
    return { state: { ...state, font_size: mutation.font_size }, changed: true };
  }
  if ("youtube_throttle" in mutation) {
    if (typeof mutation.youtube_throttle !== "boolean") return unchanged(state);
    if (state.youtube_throttle === mutation.youtube_throttle) return unchanged(state);
    return { state: { ...state, youtube_throttle: mutation.youtube_throttle }, changed: true };
  }
  if ("use_context_menu" in mutation) {
    if (typeof mutation.use_context_menu !== "boolean") return unchanged(state);
    if (state.use_context_menu === mutation.use_context_menu) return unchanged(state);
    return { state: { ...state, use_context_menu: mutation.use_context_menu }, changed: true };
  }
  if ("download_directory" in mutation) {
    if (typeof mutation.download_directory !== "string") return unchanged(state);
    const validated = validateDirectory(mutation.download_directory);
    if (validated.tag === "Err") return unchanged(state);
    if (state.download_directory === validated.value) return unchanged(state);
    return { state: { ...state, download_directory: validated.value }, changed: true };
  }
  if ("preferred_discovered_order" in mutation) {
    if (!["SMART", "OLDEST", "NEWEST"].includes(mutation.preferred_discovered_order)) {
      return unchanged(state);
    }
    if (state.preferred_discovered_media_order === mutation.preferred_discovered_order) {
      return unchanged(state);
    }
    return {
      state: { ...state, preferred_discovered_media_order: mutation.preferred_discovered_order },
      changed: true,
    };
  }
  if ("subtitles_language" in mutation) {
    if (
      !Array.isArray(mutation.subtitles_language) ||
      !mutation.subtitles_language.every((value) => typeof value === "string")
    ) {
      return unchanged(state);
    }
    const next = new Set(mutation.subtitles_language);
    if (next.size === 0) return unchanged(state);
    if (setEquals(next, state.subtitle_languages)) return unchanged(state);
    return { state: { ...state, subtitle_languages: next }, changed: true };
  }
  // Unknown/extra keys: shipped handler ends with `else a.data;` (no write).
  return unchanged(state);
}

/**
 * `set_default_action` (channel 1, E §3.1/E30): only `download_audio` is stored per hostname;
 * every other action replaces the global default. The shipped handler also deletes the
 * per-hostname entry before applying, then refreshes the tab meta (side effect, shell job).
 */
export function applySetDefaultAction(
  state: PersistentSettings,
  payload: SetDefaultActionPayload,
): SettingsMutationResult {
  const { action } = payload;
  const hostname = normalizeHostname(payload.hostname);
  // A hostname that cannot be canonicalised, or an action outside the proven set, would be
  // stored as a preference no page lookup could ever match: drop the command, do not half-apply.
  if (hostname === undefined || !isDefaultAction(action)) return unchanged(state);
  const hadPerHost = state.default_action_per_hostname.has(hostname);
  const perHost = state.default_action_per_hostname.get(hostname);
  if (action === "download_audio") {
    if (perHost === "download_audio") return unchanged(state);
    return {
      state: { ...state, default_action_per_hostname: new Map(state.default_action_per_hostname).set(hostname, action) },
      changed: true,
    };
  }
  const mapChanged = hadPerHost;
  const defaultChanged = state.default_action !== action;
  if (!mapChanged && !defaultChanged) return unchanged(state);
  const nextMap = new Map(state.default_action_per_hostname);
  nextMap.delete(hostname);
  return { state: { ...state, default_action_per_hostname: nextMap, default_action: action }, changed: true };
}

/**
 * Effective default action for a page URL: exact-hostname override wins, else the global
 * default (proven `Zy`, pretty 22484-22488). Both sides of the lookup are canonicalised by
 * {@link normalizeHostname}, so a stored key and a page can never disagree on case or IDN form.
 */
export function effectiveDefaultAction(
  state: PersistentSettings,
  url?: URL | string,
): DefaultAction {
  const hostname = url === undefined ? undefined : normalizeHostname(url instanceof URL ? url.hostname : url);
  if (hostname !== undefined) {
    const perHost = state.default_action_per_hostname.get(hostname);
    if (perHost !== undefined) return perHost;
  }
  return state.default_action;
}

// ---------------------------------------------------------------------------
// Whole-state serialisation (`D_`/`ae` write, `Eb`/`ze`+zod read; E22)
// ---------------------------------------------------------------------------

/** Encode the whole state for `chrome.storage.local["global_persistent_state"]`. */
export function encodeState(state: PersistentSettings): unknown {
  return encode(state);
}

/**
 * Restore one stored field against its default.
 *
 * A field whose stored value no longer has the shape the runtime expects falls back to its
 * default, and plain objects are restored key by key (unknown keys are dropped). Stored state can
 * come from an older version, a different build, or a partially failed write: it must never leak
 * `undefined` into consumers that rely on the full field shape.
 */
function restoreField(value: unknown, template: unknown): unknown {
  if (template instanceof Map) return value instanceof Map ? value : template;
  if (template instanceof Set) return value instanceof Set ? value : template;
  if (Array.isArray(template)) return Array.isArray(value) ? value : template;
  if (template !== null && typeof template === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return template;
    const source = value as Record<string, unknown>;
    const templateRecord = template as Record<string, unknown>;
    const restored: Record<string, unknown> = {};
    for (const key of Object.keys(templateRecord)) {
      restored[key] = restoreField(source[key], templateRecord[key]);
    }
    return restored;
  }
  if (typeof template === "number") {
    return typeof value === "number" && Number.isFinite(value) ? value : template;
  }
  if (typeof template === "string") return typeof value === "string" ? value : template;
  if (typeof template === "boolean") return typeof value === "boolean" ? value : template;
  return template;
}

/** A stored field restorer that needs more than the generic shape check. */
type FieldRestorer = (value: unknown, fallback: unknown) => unknown;

/**
 * Fields restored by hand: `null` is a real quality preference, the compiled naming rules are
 * derived from the rules file, and the two container fields have element shapes a generic check
 * cannot see (and consumers that would throw on a wrong one).
 */
const FIELD_RESTORERS: Partial<Record<keyof PersistentSettings, FieldRestorer>> = {
  default_action: (value, fallback) => (isDefaultAction(value) ? value : fallback),
  dockmode: (value, fallback) =>
    value === "popup" || value === "sidebar" || value === "window" ? value : fallback,
  preferred_audio_strategy: (value, fallback) =>
    value === "original" || value === "user_language" ? value : fallback,
  preferred_av_muxer: (value, fallback) => (value === "mp4" || value === "mkv" ? value : fallback),
  preview_mode: (value, fallback) =>
    value === "none" || value === "image" || value === "video" ? value : fallback,
  ui_theme: (value, fallback) =>
    value === "system" || value === "light" || value === "dark" ? value : fallback,
  popup_size: (value, fallback) =>
    value === "big" || value === "medium" || value === "small" ? value : fallback,
  font_size: (value, fallback) =>
    value === "verylarge" || value === "large" || value === "default" ? value : fallback,
  preferred_discovered_media_order: (value, fallback) =>
    value === "SMART" || value === "OLDEST" || value === "NEWEST" ? value : fallback,
  history_days: (value, fallback) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback,
  experiments: (value, fallback) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
    const restored: Record<string, boolean> = {
      ...(fallback as Record<string, boolean>),
    };
    for (const [key, enabled] of Object.entries(value as Record<string, unknown>)) {
      if (typeof enabled === "boolean") restored[key] = enabled;
    }
    return restored;
  },
  downloaded: (value, fallback) => {
    if (!(value instanceof Map)) return fallback;
    const records = new Map<string, DownloadedRecord>();
    for (const [key, record] of value) {
      if (
        typeof key === "string" &&
        record !== null &&
        typeof record === "object" &&
        !Array.isArray(record) &&
        typeof (record as DownloadedRecord).download_timestamp === "number" &&
        Number.isFinite((record as DownloadedRecord).download_timestamp) &&
        typeof (record as DownloadedRecord).path === "string"
      ) {
        records.set(key, record as DownloadedRecord);
      }
    }
    return records;
  },
  custom_strings: (value, fallback) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
    const source = value as { addon?: unknown; web?: unknown };
    const filter = (raw: unknown): Map<string, string> => {
      const result = new Map<string, string>();
      if (!(raw instanceof Map)) return result;
      for (const [key, text] of raw) {
        if (typeof key === "string" && typeof text === "string") result.set(key, text);
      }
      return result;
    };
    return { addon: filter(source.addon), web: filter(source.web) };
  },
  // Concurrency consumers (`setTotalCapacity`) reject anything below 1; a corrupted stored value
  // must repair to the default instead of failing the boot that applies it.
  max_concurrent_downloads: (value, fallback) =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? value : fallback,
  preferred_quality: (value, fallback) =>
    value === null || (typeof value === "number" && Number.isFinite(value)) ? value : fallback,
  smartnaming: (value) => {
    // `compiled` is derived from `source`, so a state written without it (or with a stale copy)
    // is rebuilt instead of discarding the user's rules file.
    const source =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as { source?: unknown }).source
        : undefined;
    const text = typeof source === "string" ? source : null;
    return { source: text, compiled: loadSmartnaming(text) };
  },
  default_action_per_hostname: (value, fallback) => {
    if (!(value instanceof Map)) return fallback;
    const perHost = new Map<string, DefaultAction>();
    for (const [rawHost, action] of value) {
      const hostname = normalizeHostname(rawHost);
      // An entry with an unusable host or action could never match a page lookup; drop it.
      if (hostname !== undefined && isDefaultAction(action)) perHost.set(hostname, action);
    }
    return perHost;
  },
  remote_behaviours: (value, fallback) => {
    const restored = restoreField(value, fallback) as RemoteBehaviours;
    const websites = restored.websites;
    // Feature gates call `websites.get(hash).has(domain)`; a map whose values are not hash sets
    // would throw on the first detection instead of just falling back to the default table.
    const usable =
      websites instanceof Map &&
      [...websites.entries()].every(
        ([flag, domains]) =>
          typeof flag === "string" && domains instanceof Set && [...domains].every((hash) => typeof hash === "string"),
      );
    const defaults = (fallback as RemoteBehaviours).websites;
    if (!usable) return { ...restored, websites: defaults };
    // A ruleset stored by an earlier version may still carry a downloaded detection block list.
    const kept = new Map(websites);
    kept.set(LOCAL_ONLY_BEHAVIOUR, defaults.get(LOCAL_ONLY_BEHAVIOUR) ?? new Set<string>());
    return { ...restored, websites: kept };
  },
};

/**
 * Decode a stored state and restore it against the defaults.
 *
 * Missing top-level fields and fields whose stored value no longer matches the expected shape are
 * repaired field by field, mirroring the shipped per-field zod fallback in `xb` (pretty
 * 21036-21058): a stored state that predates a field, or was written only partially, must boot
 * into a complete state instead of carrying half-valid values into every consumer. `jwt`
 * (excluded from this interface) simply stays undecoded if present in an original state.
 */
export function decodeState(wire: unknown): PersistentSettings {
  let decoded: unknown;
  try {
    decoded = decode(wire);
  } catch {
    // Undecodable storage is treated like empty storage: defaults are better than a failed boot.
    return createDefaultSettings();
  }
  const defaults = createDefaultSettings();
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return defaults;
  const source = decoded as Record<string, unknown>;
  const result: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(defaults) as Array<keyof PersistentSettings>) {
    const value = source[key];
    if (value === undefined) continue;
    const restorer = FIELD_RESTORERS[key];
    result[key] = restorer !== undefined ? restorer(value, defaults[key]) : restoreField(value, defaults[key]);
  }
  if ((result.version as number) < SETTINGS_VERSION) {
    // Written by a version without a settings page: its 1080 is the old built-in value, not a wish.
    if (result.preferred_quality === 1080) result.preferred_quality = null;
    result.version = SETTINGS_VERSION;
  }
  return result as unknown as PersistentSettings;
}
