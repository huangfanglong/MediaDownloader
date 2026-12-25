/**
 * Service-worker composition root: the rebuilt loop.
 *
 * Evidence: 01-messaging-runtime.md (topology, message catalogue, settings, UI contract),
 * 02-detection-pipeline.md (sniffing/registry), 03-manifest-resolution.md (enrichment, plans),
 * 04-download-transfer.md (queue, worker handshake, save).
 *
 * All browser APIs come through `BrowserGateway`, so this file can be driven end-to-end by fakes
 * in `test/integration.test.ts`.
 */
import type {
  BrowserGateway,
  Envelope,
  TabInfo,
  WebRequestDetails,
} from "./gateways.js";
import type {
  DownloadPlan,
  DownloadProgress,
  MediaItem,
  TabMeta,
  TransferOutcome,
} from "../core/types.js";
import {
  PROGRESS_INTERVAL_MS,
  encryptedMediaMessage,
  httpFailureReason,
  otherFailureReason,
  userAbortReason,
} from "../core/types.js";
import { Channel } from "../protocol/channels.js";
import { MSG, parseDoDownloadPayload, type DoDownloadPayload } from "../protocol/messages.js";
import { decode, encode } from "../protocol/serde.js";
import { buildPanelSnapshot, type PanelSnapshot } from "./panel-snapshot.js";
import { debugInfo } from "./log.js";
import { filterFocusedMedia, focusKey, type MediaFocusState } from "./focus.js";
import { releaseMatchingMedia, restoreMatchingMedia } from "./playback-coordination.js";
import { REBUILD_MESSAGES } from "../protocol/rebuild-messages.js";
import type { Result } from "../core/option.js";
import { isErr } from "../core/option.js";
import { DiscoveryEngine, SNIFF_RESOURCE_TYPES, type BehaviourGate } from "../discovery/engine.js";
import { buildPlan } from "../plan/build.js";
import { applyOutputFormat, normalizeOutputFormat, type OutputFormat } from "../plan/output-format.js";
import { fetchBytes, type FetchLike } from "../transfer/fetch.js";
import { MAX_CAPTURED_URL_LENGTH } from "../transfer/capture-limits.js";
import type { RedirectStep } from "../transfer/checked-fetch.js";
import { isPageRelayEligible } from "../transfer/relay-policy.js";
import { markOf, withoutFragment } from "../transfer/request-mark.js";
import { CONNECTION_LOST } from "../transfer/retry.js";
import { isRangeBoundCdn } from "../transfer/ranged.js";
import {
  isSafeManifestUrl,
  manifestEnrichmentAllowed,
  observedRequestKey,
} from "../transfer/url-safety.js";
import { buildDownloadRequest, composeFilename } from "../transfer/save.js";
import { DownloadQueue } from "../transfer/queue.js";
import {
  createDefaultSettings,
  decodeState,
  effectiveDefaultAction,
  encodeState,
  applyRemoteRuleset,
  parseRemoteRuleset,
  pruneDownloadHistory,
} from "../settings/local.js";
import type { PersistentSettings } from "../settings/local.js";
import { isFlagEnabled, rulesetUrl, type Behaviours } from "../settings/flags.js";
import { composeContextMenuItems, MEDIA_MENU_PREFIX, type ContextMenuItem } from "./context-menu.js";
import type { BadgeCounts } from "./badge.js";
import { BrowserSaver } from "./browser-save.js";
import { PageContext } from "./page-context.js";
import { Redirects } from "./redirects.js";
import { validateDownloadPlan } from "./plan-validation.js";
import {
  applyDownloadProgress,
  createSessionState,
  interruptedDownloadName,
  reconcileRestoredSession,
  redactSessionForStorage,
  SAVED_NOTICES,
  type DownloadedRecord,
  type DownloadingEntry,
  type NotificationRecord,
  type SessionState,
} from "./session-state.js";
import { reportFinished } from "./download-report.js";
import { applySettingsCommand, decodeMaybe } from "./settings-commands.js";
import { collectTabMeta, refreshedTabMeta, renameTabMeta } from "./tab-meta.js";
import { TabPreviews } from "./tab-previews.js";
import { Toolbar } from "./toolbar.js";
import { createWorkerChannel, WorkerClient, workerErrorMessage } from "./worker-client.js";
import { isRelayStreamMessage, WorkerRelay } from "./worker-relay.js";
import { SessionPublisher } from "./session-publisher.js";
import { SilenceTimer } from "./silence-timer.js";
import { openOpfsRoot, removeStagedFile, type OpfsRoot } from "./staging.js";
import { detectPlatform, type PlatformProfile } from "./platform.js";
import { HeaderReplay, normalizeHeaderReplayUrl } from "./header-replay.js";
import { ManifestEnrichment } from "./manifest-enrichment.js";
import { TabHealing } from "./tab-healing.js";

/** Storage keys proven in the original (01 §5). */
export const PERSISTENT_KEY = "global_persistent_state";
export const SESSION_KEY = "global_session_state";
/** Offscreen document that hosts the download worker. */
export const OFFSCREEN_URL = "/factory/factory.html";

export interface ServiceWorkerOptions {
  gateway: BrowserGateway;
  fetchImpl: FetchLike;
  now?: () => number;
  downloadIdFactory?: () => string;
  /** OPFS access, injectable for tests. */
  opfsRoot?: () => Promise<OpfsRoot | undefined>;
  platform?: PlatformProfile;
  queue?: DownloadQueue;
  workerClient?: WorkerClient;
  /** Production enables the daily ruleset refresh; tests keep it opt-in. */
  refreshRemoteRuleset?: boolean;
  /** Overall transfer deadline in ms; overridable so tests can exercise the expiry path. */
  transferDeadlineMs?: number;
}

/** Per-row choices a download command carries; absent fields fall back to settings/defaults. */
interface DownloadSelection {
  preferredEntry?: number;
  requestedFormat?: OutputFormat;
  requestedSource?: "fmt" | "hls";
}

export class MediaDownloaderService {
  private readonly gateway: BrowserGateway;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly downloadIdFactory: () => string;
  private readonly opfsRoot: () => Promise<OpfsRoot | undefined>;
  private readonly platform: PlatformProfile;
  private readonly engine: DiscoveryEngine;
  private readonly queue: DownloadQueue;
  private readonly worker: WorkerClient;
  private readonly refreshRemoteRuleset: boolean;
  private readonly transferDeadlineMs: number;
  private settings: PersistentSettings = createDefaultSettings();
  private session: SessionState = createSessionState();
  private readonly disposers: Array<() => void> = [];
  /** Resolved once `start()` has restored state; handlers registered synchronously await it. */
  private readonly ready: Promise<void>;
  /** Focused media identities reported by the page (QOL: show the playing clip only). */
  private readonly focusByTab = new Map<number, MediaFocusState>();
  private readonly previews = new TabPreviews();
  private readonly saver: BrowserSaver;
  private readonly pageContext: PageContext;
  private readonly relay: WorkerRelay;
  private readonly redirects: Redirects;
  private readonly toolbar: Toolbar;
  private readonly enriching = new Set<string>();
  private readonly headerReplay: HeaderReplay;
  private readonly manifests: ManifestEnrichment;
  private readonly tabHealing: TabHealing;
  /** Media hashes with a download in flight (review 4.1 duplicate downloads). */
  /** Decides when state reaches the panel and when the session is written. */
  private readonly publisher: SessionPublisher;
  /** Last accepted progress update per download (the 2 Hz contract in core/types.ts). */
  private readonly lastProgressEmitAt = new Map<string, number>();
  /** Whether the last accepted worker update carried a determinate percentage. */
  private readonly lastProgressWasKnown = new Map<string, boolean>();
  /** Downloads the user cancelled; their relay teardown is not a transfer failure. */
  private readonly userCancelled = new Set<string>();
  /**
   * Cancels work the service itself drives for a download (the bounded-range path fetches and
   * stages here rather than in the download worker, which has its own abort message).
   */
  private readonly transferAborts = new Map<string, AbortController>();
  /** Give a running transfer's requests to a further host the page's headers, too. */
  private readonly headerHosts = new Map<string, (url: URL) => Promise<void>>();
  /** Re-arms the transfer's silence window; driven by raw progress reports (onProgress). */
  private readonly transferTouches = new Map<string, () => void>();
  /** Keeps the MV3 worker alive while transfers run (review 4.2). */
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  /** URLs the browser actually requested per tab, and when (for safe manifest auto-enrichment). */
  private readonly observedRequests = new Map<number, Map<string, number>>();
  /** Addresses each tab has left behind; tells an answer about the current page from a late one. */
  private readonly pageVisits = new Map<number, number>();
  /** The address each tab was last seen at. */
  private readonly addresses = new Map<number, string>();
  /** Tabs whose page is at another address than when it was asked for its details. */
  private readonly movedTabs = new Set<number>();
  /** Exact encoded payload last handed to the panel; identical content is not re-sent. */
  private lastSnapshotSignature = "";
  /** Per-page-load panel nonce; a new panel must be answered even when nothing changed. */
  private lastPanelInstance: string | null = null;
  /** Open panels by nonce, with the time of their last poll. */
  private readonly panelPolls = new Map<string, number>();
  private markReady!: () => void;
  /** Window that currently owns keyboard focus, plus each window's last active tab. */
  private focusedWindowId: number | undefined;
  private readonly activeTabByWindow = new Map<number, number>();

  constructor(options: ServiceWorkerOptions) {
    this.gateway = options.gateway;
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
    this.downloadIdFactory = options.downloadIdFactory ?? (() => `download_${crypto.randomUUID()}`);
    this.opfsRoot = options.opfsRoot ?? openOpfsRoot;
    this.transferDeadlineMs = options.transferDeadlineMs ?? TRANSFER_DEADLINE_MS;
    this.platform =
      options.platform ??
      detectPlatform({
        userAgent: globalThis.navigator?.userAgent ?? "",
        hasSidePanel: typeof (this.gateway as { sidePanel?: unknown }).sidePanel !== "undefined",
      });
    const gate: BehaviourGate = {
      enabled: (flag, host) => isFlagEnabled(this.settings.remote_behaviours, flag, host),
    };
    this.engine = new DiscoveryEngine({ flags: gate, now: this.now });
    this.headerReplay = new HeaderReplay(this.gateway.network, this.now, this.gateway.runtime.id);
    this.manifests = new ManifestEnrichment(this.fetchImpl, this.engine, this.now, () => ({
      strategy: this.settings.preferred_audio_strategy,
      languages: this.settings.preferred_audio_languages,
    }));
    this.tabHealing = new TabHealing(this.gateway);
    this.redirects = new Redirects(this.gateway.runtime.getUrl("/").replace(/\/$/u, ""));
    this.saver = new BrowserSaver(this.gateway);
    this.toolbar = new Toolbar(this.gateway, () => this.contextMenuItems());
    this.pageContext = new PageContext({
      gateway: this.gateway,
      redirects: this.redirects,
      entryFor: (downloadId) => this.session.downloading.get(downloadId),
    });
    this.queue =
      options.queue ??
      new DownloadQueue(
        this.settings.max_concurrent_downloads,
        this.settings.youtube_throttle ? 1 : this.settings.max_concurrent_downloads,
        6000,
      );
    this.worker =
      options.workerClient ??
      new WorkerClient({
        channel: createWorkerChannel(() => this.gateway.workerBus.openWorkerChannel()),
        offscreen: this.gateway.offscreen,
        offscreenUrl: this.gateway.runtime.getUrl(OFFSCREEN_URL),
        onLateOutcome: (outcome) => {
          if (outcome.internal_filename === undefined) return;
          void this.opfsRoot()
            .then((root) => root ? removeStagedFile(root, outcome.internal_filename as string) : undefined)
            .catch(() => undefined);
        },
        onFetchText: (request) => this.pageContext.fetchText(request.download_id, request.url),
        onFetchBytes: (request) =>
          this.pageContext.fetchBytes(request.download_id, request.url, request.range),
        onNextStop: (request) => this.nextStop(request.download_id, request.mark),
        onPrepareHosts: (request) => this.prepareHosts(request.download_id, request.origins),
      });
    this.relay = new WorkerRelay({
      runtime: this.gateway.runtime,
      worker: this.worker,
      fetchImpl: this.fetchImpl,
      redirects: this.redirects,
      onProgress: (downloadId, progress) => this.onProgress(downloadId, progress),
    });
    this.refreshRemoteRuleset = options.refreshRemoteRuleset === true;

    this.ready = new Promise<void>((resolve) => {
      this.markReady = resolve;
    });
    this.publisher = new SessionPublisher({
      now: () => this.now(),
      pushUi: () => this.pushPanelSnapshot(),
      persist: () => this.persistSession(),
    });
    // MV3 wakes the service worker for events only when listeners were added synchronously in
    // the first task. Register them here; every handler awaits `ready` before touching state.
    this.subscribeWebRequest();
    this.subscribeTabs();
    this.subscribeMessages();
    this.disposers.push(this.saver.keepNames());
    this.subscribeContextMenuClicks();
    // On install/update every already-open tab still runs the PREVIOUS extension context's
    // content scripts. Force a fresh injection there so updates do not silently kill detection.
    this.disposers.push(
      this.gateway.runtime.onInstalled(() => {
        void this.tabHealing.heal(true);
      }),
    );
    console.info("[media-downloader] service worker constructed");
  }

  /** Read-only views used by tests and the panel. */
  getSettings(): PersistentSettings {
    return this.settings;
  }

  getSession(): SessionState {
    return this.session;
  }

  getQueue(): DownloadQueue {
    return this.queue;
  }

  getEngine(): DiscoveryEngine {
    return this.engine;
  }

  /**
   * Boot: restore state, report downloads interrupted by the previous worker, publish.
   * Listeners are already registered.
   */
  async start(): Promise<void> {
    try {
      await this.restoreState();
    } catch (error) {
      console.error("[media-downloader] service worker restore failed", error);
      this.session = createSessionState();
    }
    try {
      await this.headerReplay.clearStaleRules();
    } catch (error) {
      console.error("[media-downloader] stale header rule cleanup failed", error);
    }
    try {
      await this.resolveCurrentTab();
      await this.publish();
    } catch (error) {
      console.error("[media-downloader] service worker publish failed", error);
    }
    try {
      void this.tabHealing.heal();
    } catch (error) {
      console.error("[media-downloader] content script healing failed", error);
    }
    console.info("[media-downloader] service worker ready");
    this.markReady();
    // Every event handler waits for `ready`, so nothing that depends on a remote host may run
    // before it: an unresponsive ruleset server used to stop detection and leave the panel empty.
    if (this.refreshRemoteRuleset) {
      void this.refreshRemoteRulesetIfDue().catch((error: unknown) => {
        console.warn("[media-downloader] remote ruleset refresh failed", error);
      });
    }
  }

  stop(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.worker.dispose();
  }

  /**
   * Refresh the remote behaviour ruleset at most once per day, in the background.
   *
   * The attempt is recorded before the request, so a worker that is stopped while waiting does not
   * contact the server again on every start. The request carries no cookies and is time-limited.
   */
  private async refreshRemoteRulesetIfDue(): Promise<void> {
    const now = this.now();
    if (
      this.settings.ruleset_last_refresh_ms > 0 &&
      now - this.settings.ruleset_last_refresh_ms < 24 * 60 * 60 * 1000
    ) {
      return;
    }
    this.settings = { ...this.settings, ruleset_last_refresh_ms: now };
    await this.persistSettings();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RULESET_TIMEOUT_MS);
    try {
      const fetched = await fetchBytes(
        this.fetchImpl,
        rulesetUrl(),
        { headers: new Headers(), credentials: "omit" },
        { maxBytes: 2 * 1024 * 1024, redirect: "error", signal: controller.signal },
      );
      if (fetched.tag === "Err") return;
      const parsed = parseRemoteRuleset(
        JSON.parse(new TextDecoder().decode(fetched.value.bytes)) as unknown,
      );
      if (parsed === undefined) return;
      this.settings = applyRemoteRuleset(this.settings, parsed, now);
      await this.persistSettings();
      await this.publish();
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private async restoreState(): Promise<void> {
    const stored = (await this.gateway.storage.local.get(PERSISTENT_KEY).catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (stored[PERSISTENT_KEY] !== undefined) {
      this.settings = decodeState(stored[PERSISTENT_KEY]);
      this.applyQueueCapacities();
    }
    const sessionStored = (await this.gateway.storage.session.get(SESSION_KEY).catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (sessionStored[SESSION_KEY] !== undefined) {
      try {
        const restored = reconcileRestoredSession(decode(sessionStored[SESSION_KEY]) as SessionState);
        this.session = restored.session;
        this.rehydrateDiscovery();
        this.reportInterruptedDownloads(restored.interrupted);
      } catch (error) {
        console.error("[media-downloader] stored session could not be restored", error);
        this.session = createSessionState();
      }
    }
    if (pruneDownloadHistory(this.settings, this.now())) await this.persistSettings();
  }

  /**
   * The panel snapshot and the context menu read the discovery engine, while the persisted session
   * keeps its own per-tab media maps. A restarted worker starts with an empty engine, so the
   * restored maps must be inserted before the first publish or sniffed media vanish from both
   * surfaces until the page reports them again.
   */
  private rehydrateDiscovery(): void {
    for (const [tabId, tab] of this.session.discovered) {
      for (const media of tab.media.values()) this.engine.insertExternal(media, tabId);
    }
  }

  private async persistSettings(): Promise<void> {
    await this.gateway.storage.local
      .set({ [PERSISTENT_KEY]: encodeState(this.settings) })
      .catch(() => undefined);
  }

  /** Track the active tab from boot; later kept in sync by `tabs.onActivated`. */
  private async resolveCurrentTab(): Promise<void> {
    const [active] = await this.gateway.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    if (active?.id !== undefined) {
      this.focusedWindowId = active.windowId;
      if (active.windowId !== undefined) {
        this.activeTabByWindow.set(active.windowId, active.id);
      }
      this.session.current_win_tab = {
        tab_id: active.id,
        ...(active.windowId !== undefined ? { win_id: active.windowId } : {}),
      };
    }
  }

  private async persistSession(): Promise<void> {
    await this.gateway.storage.session
      .set({ [SESSION_KEY]: encode(redactSessionForStorage(this.session)) })
      .catch(() => undefined);
  }

  /** Push observable state (badge, icon, session snapshot) to the browser UI and persist it. */
  async publish(): Promise<void> {
    await this.publisher.structural();
    const currentTab = this.session.current_win_tab.tab_id;
    const visibleMedia = filterFocusedMedia(
      currentTab === undefined ? [] : [...(this.engine.mediaForTab(currentTab)?.values() ?? [])],
      currentTab === undefined ? undefined : this.focusByTab.get(currentTab),
      this.now(),
    );
    const badge: BadgeCounts = {
      notificationCount: [...this.session.notifications.values()].filter(
        (record) => record.seen_by === undefined,
      ).length,
      downloadingCount: this.session.downloading.size,
      mediaCount: visibleMedia.length,
    };
    await this.toolbar.showBadge(badge);
    await this.toolbar.showMenu();
    this.refreshKeepAlive();
  }

  /** Keep the MV3 worker alive while transfers are in flight (review 4.2). */
  private refreshKeepAlive(): void {
    // Boot detaches rows left over from a previous worker, so every entry here is a transfer this
    // worker instance owns and can still finish.
    const active = this.session.downloading.size > 0;
    if (active && this.keepAliveTimer === undefined) {
      this.keepAliveTimer = setInterval(() => {
        void this.gateway.runtime.keepAlive?.().catch(() => undefined);
      }, 20_000);
    } else if (!active && this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  /**
   * Tell open panel pages about state changes.
   *
   * The snapshot is only sent when its encoded content actually changed (or when a panel that has
   * not received one asks), so a publish that changes only non-visual state, or a recovering poll
   * from a panel that is already up to date, costs no message and no panel render.
   */
  private pushPanelSnapshot(force = false): void {
    const payload = encode(this.panelSnapshot());
    const signature = JSON.stringify(payload);
    if (!force && signature === this.lastSnapshotSignature) return;
    this.lastSnapshotSignature = signature;
    this.sendToContent({
      msg: { name: REBUILD_MESSAGES.SessionSnapshot, data: payload },
      channel: Channel.FromServiceToContent,
    });
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  private subscribeWebRequest(): void {
    const filter = { urls: ["<all_urls>"], types: [...SNIFF_RESOURCE_TYPES] };
    const requestExtra = this.platform.needsExtraHeaders
      ? ["requestHeaders", "extraHeaders"]
      : ["requestHeaders"];
    const responseExtra = this.platform.needsExtraHeaders
      ? ["responseHeaders", "extraHeaders"]
      : ["responseHeaders"];

    const register = (
      kind: "onSendHeaders" | "onResponseStarted",
      handler: (details: WebRequestDetails) => void,
      extra: string[],
    ): void => {
      const mount = (spec: string[]): (() => void) =>
        kind === "onSendHeaders"
          ? this.gateway.webRequest.onSendHeaders(handler, filter, spec)
          : this.gateway.webRequest.onResponseStarted(handler, filter, spec);
      try {
        this.disposers.push(mount(extra));
      } catch (error) {
        console.warn("[media-downloader] webRequest registration failed, retrying without extraHeaders", error);
        this.disposers.push(mount(extra.filter((entry) => entry !== "extraHeaders")));
      }
    };
    register(
      "onSendHeaders",
        (details) => {
          if (markOf(details.url) !== undefined) return; // one of our own requests, not the page's
          this.engine.onSendHeaders({
            requestId: details.requestId,
            url: details.url,
            tabId: details.tabId,
            frameId: details.frameId,
            type: details.type,
            timeStamp: details.timeStamp,
            requestHeaders: details.requestHeaders ?? [],
            ...(details.initiator ? { initiator: details.initiator } : {}),
          });
          // Both consumers need the same URL object: parse once here instead of repeating it.
          const url = details.url.length > MAX_CAPTURED_URL_LENGTH ? undefined : safeUrl(details.url);
          if (url === undefined) return;
          this.rememberObservedRequest(details.tabId, url);
          if (details.requestHeaders && details.requestHeaders.length > 0) {
            this.headerReplay.remember(url, details.requestHeaders, {
              tabId: details.tabId,
              frameId: details.frameId,
              ...(details.initiator ? { initiator: details.initiator } : {}),
            });
          }
        },
        requestExtra,
      );
    register(
      "onResponseStarted",
        (details) => {
          if (markOf(details.url) !== undefined) return;
          const url = safeUrl(details.url);
          if (url !== undefined) this.rememberObservedRequest(details.tabId, url);
          void this.handleResponse(details);
        },
        responseExtra,
      );
    this.disposers.push(
      this.gateway.webRequest.onRedirectOrError((details) => this.redirects.note(details), {
        urls: ["<all_urls>"],
        types: ["xmlhttprequest"],
      }),
    );
  }

  private subscribeTabs(): void {
    this.disposers.push(
      this.gateway.tabs.onRemoved((tabId) => {
        void this.ready.then(() => {
          this.forgetPage(tabId);
          this.addresses.delete(tabId);
          this.movedTabs.delete(tabId);
          if (this.session.current_win_tab.tab_id === tabId) this.session.current_win_tab = {};
          void this.publish();
        });
      }),
    );
    this.disposers.push(
      this.gateway.tabs.onUpdated((tabId, { url }) => {
        if (url === undefined) return;
        void this.ready.then(() => {
          const before = this.addresses.get(tabId) ?? this.session.discovered.get(tabId)?.meta?.url?.href;
          this.addresses.set(tabId, url);
          // A jump within the page changes nothing about its media.
          if (before !== undefined && withoutFragment(before) === withoutFragment(url)) return;
          const isSameSite = before === undefined || safeUrl(before)?.origin === safeUrl(url)?.origin;
          // On the same site it can still be the same page. A new one says so itself, see `openPage`.
          if (isSameSite && /^https?:/u.test(url)) this.movePage(tabId);
          else this.forgetPage(tabId);
          void this.publish();
        });
      }),
    );
    this.disposers.push(
      this.gateway.tabs.onActivated(({ tabId, windowId }) => {
        void this.ready.then(() => {
          this.activeTabByWindow.set(windowId, tabId);
          if (this.focusedWindowId === undefined || this.focusedWindowId === windowId) {
            this.session.current_win_tab = { tab_id: tabId, win_id: windowId };
            void this.publish();
          }
        });
      }),
    );
    this.disposers.push(
      this.gateway.windows.onFocusChanged((windowId) => {
        if (windowId < 0) return;
        void this.ready.then(async () => {
          this.focusedWindowId = windowId;
          let tabId = this.activeTabByWindow.get(windowId);
          if (tabId === undefined) {
            const [active] = await this.gateway.tabs
              .query({ active: true, windowId })
              .catch(() => []);
            tabId = active?.id;
            if (tabId !== undefined) this.activeTabByWindow.set(windowId, tabId);
          }
          if (tabId === undefined) return;
          this.session.current_win_tab = { tab_id: tabId, win_id: windowId };
          void this.publish();
        });
      }),
    );
  }

  /** Drop everything known about the page a tab was showing, or everything from before `time`. */
  private forgetPage(tabId: number, time = Number.POSITIVE_INFINITY): void {
    this.engine.clearTab(tabId, time);
    this.focusByTab.delete(tabId);
    this.previews.clear(tabId);
    const requests = [...(this.observedRequests.get(tabId) ?? [])].filter(([, at]) => at >= time);
    if (requests.length > 0) this.observedRequests.set(tabId, new Map(requests));
    else this.observedRequests.delete(tabId);
    this.session.discovered.delete(tabId);
    if (this.engine.mediaForTab(tabId).size > 0) this.refreshTab(tabId);
    this.movedTabs.delete(tabId);
    this.pageVisits.set(tabId, (this.pageVisits.get(tabId) ?? 0) + 1);
  }

  /** The page went to another address without being loaded anew. */
  private movePage(tabId: number): void {
    this.engine.turnPage(tabId);
    this.focusByTab.delete(tabId);
    this.movedTabs.add(tabId);
    this.pageVisits.set(tabId, (this.pageVisits.get(tabId) ?? 0) + 1);
  }

  /** The tab shows a page that has just been loaded, or one that was left and came back. */
  private async openPage(tabId: number, address: string | undefined, time: number): Promise<void> {
    if (address !== undefined) this.addresses.set(tabId, address);
    const hadMedia = this.session.discovered.has(tabId);
    this.forgetPage(tabId, time);
    if (hadMedia) await this.publish();
  }

  private subscribeMessages(): void {
    this.disposers.push(
      this.gateway.runtime.onMessage((envelope, sender, respond) => {
        if (envelope.channel === Channel.FromInjectedToService && isRelayStreamMessage(envelope.msg?.name)) {
          // The producer needs a verdict per message, so this branch answers asynchronously.
          void this.handleRelayMessage(envelope, sender, respond);
          return true;
        }
        void this.handleMessage(envelope, sender.tab?.id, sender.frameId, sender.url);
      }),
    );
  }

  /**
   * Handle one page-relay message and answer it. `accepted` is the producer's only signal that
   * its bytes were consumed, so it is true only after the chunk reached the worker.
   */
  private async handleRelayMessage(
    envelope: Envelope,
    sender: { tab?: { id?: number }; frameId?: number },
    respond: (response: unknown) => void,
  ): Promise<void> {
    let accepted = false;
    try {
      await this.ready;
      accepted = this.relay.accept(envelope, sender);
    } catch (error) {
      console.warn("[media-downloader] page relay message failed", error);
    } finally {
      respond({ accepted });
    }
  }

  /**
   * Context-menu clicks are registered at construction, together with the other listeners: a click
   * may be the event that starts this worker, so handling it after boot's async work would miss it.
   */
  private subscribeContextMenuClicks(): void {
    this.disposers.push(
      this.gateway.contextMenus.onClicked((info, tab) => {
        void this.handleContextMenuClick(info, tab);
      }),
    );
  }

  /** Resolve a clicked media entry (the menu id carries its hash) and start that download. */
  private async handleContextMenuClick(
    info: { menuItemId: string | number },
    tab?: TabInfo,
  ): Promise<void> {
    await this.ready;
    const menuItemId = String(info.menuItemId);
    const tabId = tab?.id;
    if (tabId === undefined || !menuItemId.startsWith(MEDIA_MENU_PREFIX)) return;
    const item = await this.itemToDownload(tabId, menuItemId.slice(MEDIA_MENU_PREFIX.length));
    if (item !== undefined) await this.startDownloadFor(item.media, item.meta);
  }

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  /** Enriched HLS rows are re-keyed by manifest body; match refreshes by manifest URL too. */
  private findByManifestUrl(tabId: number, media: MediaItem): MediaItem | undefined {
    const key = (media.master_url ?? media.url)?.href;
    if (key === undefined) return undefined;
    for (const candidate of this.engine.mediaForTab(tabId).values()) {
      if ((candidate.master_url ?? candidate.url)?.href === key) return candidate;
    }
    return undefined;
  }

  private async handleResponse(details: {
    requestId: string;
    url: string;
    tabId: number;
    frameId: number;
    type: string;
    method?: string;
    initiator?: string;
    statusCode?: number;
    timeStamp: number;
    responseHeaders?: Array<{ name: string; value?: string }>;
  }): Promise<void> {
    await this.ready;
    const item = this.engine.onResponseStarted({
      requestId: details.requestId,
      url: details.url,
      tabId: details.tabId,
      frameId: details.frameId,
      type: details.type,
      ...(details.method !== undefined ? { method: details.method } : {}),
      timeStamp: details.timeStamp,
      statusCode: details.statusCode ?? 200,
      responseHeaders: (details.responseHeaders ?? []).map((header) => ({
        name: header.name,
        ...(header.value !== undefined ? { value: header.value } : {}),
      })),
      ...(details.initiator ? { initiator: details.initiator } : {}),
    });
    if (!item) return;
    this.previews.remember(details.tabId, item);
    debugInfo("detected", item.type, mediaUrl(item), "tab", details.tabId);
    this.normaliseDetectedUrls(item);

    const existing =
      this.findByManifestUrl(details.tabId, item) ?? this.engine.mediaForTab(details.tabId).get(item.hash);
    if (item.type === "m3u8" && existing?.playlist !== undefined) {
      // onResponseStarted registers the fresh candidate under its URL hash before this check.
      // The enriched row is keyed by its manifest-body hash, so remove the just-registered
      // duplicate; otherwise it remains in the panel as a second, bare HLS row.
      if (existing.hash !== item.hash) this.engine.removeMedia(details.tabId, item.hash);
      // Refresh the signed URL but do not re-fetch/re-probe the already-parsed manifest.
      this.engine.refreshExternal({ ...item, hash: existing.hash }, details.tabId);
      await this.describePage(details.tabId).catch(() => undefined);
      this.refreshTab(details.tabId);
      await this.publish();
      return;
    }
    await this.enrichIfNeeded(item, details.tabId);
    // A guessed JSON manifest is only registered once its body confirmed it; until then there is
    // nothing to show. (An enriched item changes its hash, a repeated response is a new object.)
    const listed = [...this.engine.mediaForTab(details.tabId).values()].some(
      (candidate) => candidate === item || candidate.hash === item.hash,
    );
    if (!listed) return;

    await this.describePage(details.tabId).catch(() => undefined);
    const tab = this.engine.mediaForTab(details.tabId);
    this.session.discovered.set(details.tabId, {
      media: new Map(tab),
      ...(this.session.discovered.get(details.tabId)?.meta
        ? { meta: this.session.discovered.get(details.tabId)?.meta as TabMeta }
        : {}),
    });
    await this.publish();
  }

  /**
   * Enrich one manifest candidate, deduplicated: concurrent responses for the same URL used to
   * fetch and attach the same playlist twice (adversarial review 2.1).
   */
  private async enrichIfNeeded(item: MediaItem, tabId: number): Promise<void> {
    if (item.type !== "m3u8" && item.type !== "mpd_playlist") return;
    const manifestUrl = item.master_url ?? item.url;
    if (manifestUrl === undefined) return;
    if (!isSafeManifestUrl(manifestUrl)) {
      debugInfo("skipping manifest enrichment for a private/unsafe host", manifestUrl.hostname);
      return;
    }
    const observed = this.observedRequests.get(tabId)?.has(observedRequestKey(manifestUrl)) ?? false;
    if (!manifestEnrichmentAllowed(manifestUrl, item.initiator, observed)) {
      debugInfo("skipping unobserved cross-origin manifest enrichment", manifestUrl.hostname);
      return;
    }
    const key = `${tabId}:${item.hash}:${item.type}`;
    if (this.enriching.has(key)) return;
    this.enriching.add(key);
    try {
      if (item.type === "m3u8") await this.manifests.enrichHls(item, tabId);
      else await this.manifests.enrichDash(item, tabId);
    } catch (error) {
      console.warn("[media-downloader] manifest enrichment failed", item.type, error);
    } finally {
      this.enriching.delete(key);
    }
  }

  /** Remember page title, thumbnail and naming rule, once per address at which media is reported. */
  private async describePage(tabId: number): Promise<void> {
    if (this.session.discovered.get(tabId)?.meta && !this.movedTabs.has(tabId)) return;
    this.movedTabs.delete(tabId);
    const meta = await this.resolveTabMeta(tabId);
    if (meta === undefined) return;
    this.session.discovered.set(tabId, { media: new Map(this.engine.mediaForTab(tabId)), meta });
  }

  /**
   * Ask a page for its details. They come back with the settings that are in force by then, and not
   * at all when the tab has moved on: both can change while the page is being asked.
   */
  private async resolveTabMeta(tabId: number): Promise<TabMeta | undefined> {
    const page = this.pageVisits.get(tabId);
    for (;;) {
      const settings = this.settings;
      const meta = await collectTabMeta(this.gateway, settings, tabId);
      if (this.pageVisits.get(tabId) !== page) return undefined;
      if (this.settings === settings) return meta;
    }
  }

  /**
   * Apply the site behaviour that strips query parameters from detected URLs
   * (`STRIP_GET_PARAM_WEBSITES`, evidence 02 D26). Applied before anything is stored or fetched.
   */
  private normaliseDetectedUrls(item: MediaItem): void {
    const host = item.initiator?.hostname;
    if (host === undefined) return;
    if (!isFlagEnabled(this.settings.remote_behaviours, "STRIP_GET_PARAM_WEBSITES", host)) return;
    if (item.url !== undefined) item.url.search = "";
    if (item.master_url !== undefined) item.master_url.search = "";
    for (const entry of item.playlist ?? []) {
      if (entry.av?.video) entry.av.video.search = "";
      if (entry.av?.audio) entry.av.audio.search = "";
    }
    for (const subtitle of item.subtitles ?? []) {
      if (subtitle.type === "http") subtitle.url.search = "";
    }
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  async handleMessage(
    envelope: Envelope,
    senderTabId?: number,
    senderFrameId?: number,
    senderUrl?: string,
  ): Promise<void> {
    await this.ready;
    const name = envelope.msg?.name;
    const data = envelope.msg?.data;
    if (envelope.channel === Channel.FromContentToService) {
      const settingsChange = applySettingsCommand(name, data, this.settings);
      if (settingsChange !== undefined) {
        if (settingsChange.changed) await this.settingsChanged(settingsChange.state);
        return;
      }
      switch (name) {
        case MSG.contentToService.DoDownload: {
          const payload = parseDoDownloadPayload(data);
          if (payload === undefined) {
            console.warn("[media-downloader] ignoring malformed do_download message");
            return;
          }
          await this.startDownload(payload);
          return;
        }
        case REBUILD_MESSAGES.MediaFocus: {
          if (senderTabId !== undefined && (senderFrameId ?? 0) === 0) {
            const urls = Array.isArray((data as { urls?: unknown })?.urls)
              ? ((data as { urls: unknown[] }).urls.filter(
                  (value): value is string => typeof value === "string" && value.length <= MAX_CAPTURED_URL_LENGTH,
                ).slice(0, 20))
              : [];
            if (urls.length > 0) {
              this.focusByTab.set(senderTabId, { urls, at: this.now() });
              await this.publish();
            }
          }
          return;
        }
        case REBUILD_MESSAGES.PrewarmWorker: {
          void this.worker.ensureReady().catch((error) => {
            console.warn("[media-downloader] download worker prewarm failed", error);
          });
          return;
        }
        case REBUILD_MESSAGES.RequestSession: {
          // A panel that did not receive this worker's last push (newly opened, or opened while
          // the worker was asleep) identifies itself with a per-page-load nonce; anything else is
          // a recovery poll that only needs an answer when the snapshot actually changed.
          const instance = panelInstanceOf(data);
          const seen = instance !== null && this.noteNotificationsSeen(instance);
          this.pushPanelSnapshot(instance === null || instance !== this.lastPanelInstance);
          if (instance !== null) this.lastPanelInstance = instance;
          if (seen) await this.publish();
          return;
        }
        case MSG.contentToService.AbortDownload:
          this.abortDownload((data as { download_id: string }).download_id);
          return;
        case MSG.contentToService.DismissMedia: {
          const payload = data as { tab_id: number; media_hash: string };
          this.engine.removeMedia(payload.tab_id, payload.media_hash);
          this.refreshTab(payload.tab_id);
          await this.publish();
          return;
        }
        case MSG.contentToService.RmNotification: {
          const payload = data as { notification_id: string };
          this.session.notifications.delete(payload.notification_id);
          await this.publish();
          return;
        }
        case MSG.contentToService.RmNotificationsAll:
          this.session.notifications.clear();
          await this.publish();
          return;
        case MSG.contentToService.ClearHistory:
          this.session.transient_history = [];
          this.settings.downloaded.clear();
          await this.persistSettings();
          await this.publish();
          return;
        case MSG.contentToService.RequestPreview: {
          // Frame previews require the FFmpeg frame extractor, which is out of scope.
          const payload = data as { media_hash: string };
          this.sendToContent({
            msg: { name: MSG.serviceToContent.OnNoPreview, data: { media_hash: payload.media_hash } },
            channel: Channel.FromServiceToContent,
          });
          return;
        }
        case MSG.contentToService.DismissBanner:
        case MSG.contentToService.ShowReviewPage:
        case MSG.contentToService.ResetSuspiciousSaveas:
          // Present in the shipped command catalogue; the rebuilt UI has no banner, review
          // prompt, or suspicious-save-as state to clear. Acknowledge without side effects.
          return;
        case MSG.contentToService.RmDownload: {
          const id = (data as { browser_download_id?: unknown } | null)?.browser_download_id;
          if (typeof id !== "number") return;
          for (const [key, record] of this.settings.downloaded) {
            if (record.browser_download_id === id) this.settings.downloaded.delete(key);
          }
          this.session.transient_history = this.session.transient_history.filter(
            (record) => record.browser_download_id !== id,
          );
          await this.persistSettings();
          await this.publish();
          return;
        }
        case MSG.contentToService.RetryDownload: {
          const payload = data as { tab_id?: unknown; media_hash?: unknown } | null;
          if (typeof payload?.tab_id !== "number" || typeof payload.media_hash !== "string") return;
          await this.startDownload({ tab_id: payload.tab_id, media_hash: payload.media_hash });
          return;
        }
        case MSG.contentToService.UpdateMediaPreferredEntry: {
          const payload = data as { media_hash?: unknown; playlist_index?: unknown } | null;
          if (typeof payload?.media_hash !== "string" || !Number.isInteger(payload.playlist_index)) return;
          const tabId = this.session.current_win_tab.tab_id;
          if (tabId === undefined) return;
          const media = this.engine.mediaForTab(tabId).get(payload.media_hash);
          const index = payload.playlist_index as number;
          if (media?.playlist === undefined || index < 0 || index >= media.playlist.length) return;
          media.preferred_entry = index;
          this.refreshTab(tabId);
          await this.publish();
          return;
        }
        case MSG.contentToService.ClearCompleted:
          this.session.transient_history = [];
          for (const [id, notification] of this.session.notifications) {
            if (SAVED_NOTICES.has(notification.type)) this.session.notifications.delete(id);
          }
          await this.publish();
          return;
        default:
          return;
      }
    }
    if (envelope.channel === Channel.FromInjectedToService) {
      if (name === MSG.injectedToService.OnMedia) {
        // Reference adapter path: a content script reported a page-world media hint.
        const raw = (data as { media?: unknown }).media;
        const media = decodeMaybe(raw) as MediaItem | undefined;
        if (media && senderTabId !== undefined) {
          if (media.frame_id === undefined && senderFrameId !== undefined && senderFrameId !== 0) {
            media.frame_id = senderFrameId;
          }
          if (this.engine.absorbRedirectedHint(media, senderTabId) !== undefined) {
            await this.describePage(senderTabId).catch(() => undefined);
            this.refreshTab(senderTabId);
            await this.publish();
            return;
          }
          const existingHint = this.findByManifestUrl(senderTabId, media);
          const alreadyKnown = this.engine.mediaForTab(senderTabId).has(media.hash) || existingHint !== undefined;
          if (alreadyKnown) {
            // Same media identity, fresh signed URL (YouTube rotates them): keep one panel row.
            // The network sniffer may have registered the URL first without enrichment; try the
            // same observed/same-origin gate as the sniffer path before fetching the manifest.
            this.previews.remember(senderTabId, media);
            const existing =
              existingHint ?? this.engine.mediaForTab(senderTabId).get(media.hash);
            this.engine.refreshExternal({ ...media, hash: existing?.hash ?? media.hash }, senderTabId);
            this.normaliseDetectedUrls(media);
            if (existing?.playlist === undefined) await this.enrichIfNeeded(media, senderTabId);
            await this.describePage(senderTabId).catch(() => undefined);
            this.refreshTab(senderTabId);
            await this.publish();
            return;
          }
          debugInfo("adapter hint", media.type, mediaUrl(media), "tab", senderTabId);
            this.previews.remember(senderTabId, media);
            const inserted = this.engine.insertExternal(media, senderTabId);
            if (inserted) {
              this.normaliseDetectedUrls(inserted);
              // Adapter hints only carry a URL; enrich only observed or same-origin manifests.
              // Cross-origin quality metadata is probed in the page context instead (page-hook).
              await this.enrichIfNeeded(inserted, senderTabId);
            await this.describePage(senderTabId).catch(() => undefined);
            this.refreshTab(senderTabId);
            await this.publish();
          }
        }
        return;
      }
      if (name === REBUILD_MESSAGES.PageOpened) {
        const { at } = (data ?? {}) as { at?: unknown };
        // Pages in frames come and go without the one that the tab shows.
        if (senderTabId !== undefined && (senderFrameId ?? 0) === 0 && typeof at === "number") {
          await this.openPage(senderTabId, senderUrl, at);
        }
        return;
      }
      if (name === MSG.injectedToService.RemoveMedia) {
        const payload = data as { hash: string };
        if (senderTabId !== undefined) {
          this.engine.removeMedia(senderTabId, payload.hash);
          this.refreshTab(senderTabId);
        }
        await this.publish();
      }
    }
  }

  private refreshTab(tabId: number): void {
    const media = this.engine.mediaForTab(tabId);
    const existing = this.session.discovered.get(tabId);
    this.session.discovered.set(tabId, {
      media: new Map(media),
      ...(existing?.meta ? { meta: existing.meta } : {}),
    });
  }

  /** JSON-safe projection consumed by the panel UI. */
  panelSnapshot(): PanelSnapshot {
    const tabId = this.session.current_win_tab.tab_id;
    const meta = tabId !== undefined ? this.session.discovered.get(tabId)?.meta : undefined;
    const media = tabId !== undefined ? this.engine.mediaForTab(tabId) : new Map<string, MediaItem>();
    const focusedMedia = filterFocusedMedia([...media.values()], tabId !== undefined ? this.focusByTab.get(tabId) : undefined, this.now());
    const withPreview =
      tabId === undefined
        ? focusedMedia
        : focusedMedia.map((item) => {
            if (item.preview_url !== undefined) return item;
            const preview = this.previews.previewFor(tabId, item);
            if (preview === undefined) return item;
            try {
              return { ...item, preview_url: new URL(preview) };
            } catch {
              return item;
            }
          });
    return buildPanelSnapshot({
      ...(tabId !== undefined ? { tabId } : {}),
      ...(meta !== undefined ? { meta } : {}),
      media: withPreview,
      downloading: this.session.downloading,
      notifications: this.session.notifications,
      settings: this.settings,
    });
  }

  /** Adopt changed settings and everything that was derived from the old ones. */
  private async settingsChanged(next: PersistentSettings): Promise<void> {
    const previous = this.settings;
    this.settings = next;
    pruneDownloadHistory(this.settings, this.now());
    this.applyQueueCapacities();
    const renamed: number[] = [];
    for (const [tabId, { meta }] of this.session.discovered) {
      if (meta === undefined) continue;
      meta.default_action = effectiveDefaultAction(next, meta.url);
      // The naming rule and target folder of a page are resolved once, when its media is found.
      if (renameTabMeta(meta, previous, next)) renamed.push(tabId);
    }
    await this.persistSettings();
    await this.publish();
    // A new rule can name another page element or another kind of title. Only the page knows those,
    // and it may be slow to answer or not answer at all, so nothing above waits for it.
    await Promise.all(
      renamed.map(async (tabId) => {
        const meta = await this.resolveTabMeta(tabId).catch(() => undefined);
        // Read the entry now: every refresh of the tab's media replaces it.
        const entry = this.session.discovered.get(tabId);
        if (meta === undefined || entry?.meta === undefined) return;
        entry.meta = refreshedTabMeta(entry.meta, meta);
        await this.publish();
      }),
    );
  }

  /**
   * One place applies the concurrency settings to the queue — boot restore and panel mutations
   * both route here, so neither can drift. The branch order keeps the queue's own invariants
   * legal while shrinking or growing: grow the total before widening its youtube slice, and
   * narrow the slice before shrinking the total.
   */
  private applyQueueCapacities(): void {
    const capacity = this.settings.max_concurrent_downloads;
    if (!Number.isInteger(capacity) || capacity < 1) return;
    const youtube = this.settings.youtube_throttle ? 1 : capacity;
    if (capacity >= this.queue.getStats().capacity) {
      this.queue.setTotalCapacity(capacity);
      this.queue.setYoutubeCapacity(youtube);
    } else {
      this.queue.setYoutubeCapacity(youtube);
      this.queue.setTotalCapacity(capacity);
    }
  }

  // -------------------------------------------------------------------------
  // Downloads
  // -------------------------------------------------------------------------

  /**
   * `do_download`: the panel addresses the registry item by tab + hash, so the full media object
   * (URLs, Headers) never has to cross the message bus.
   */
  private async startDownload(payload: DoDownloadPayload): Promise<void> {
    const item = await this.itemToDownload(payload.tab_id, payload.media_hash);
    if (item === undefined) return;
    const requestedFormat = normalizeOutputFormat(payload.output_format);
    await this.startDownloadFor(item.media, item.meta, {
      ...(payload.preferred_entry !== undefined ? { preferredEntry: payload.preferred_entry } : {}),
      ...(requestedFormat !== undefined ? { requestedFormat } : {}),
      ...(payload.source === "hls" || payload.source === "fmt" ? { requestedSource: payload.source } : {}),
    });
  }

  /**
   * What a click on a row or menu entry is about. The item can be gone by then (navigation, tab
   * close, dismiss); a click that does nothing at all looks broken, so the user is told.
   */
  private async itemToDownload(
    tabId: number,
    hash: string,
  ): Promise<{ media: MediaItem; meta: TabMeta } | undefined> {
    const media = this.engine.findMedia(tabId, hash);
    const known = this.session.discovered.get(tabId)?.meta;
    // Details that were collected at an earlier address are the ones of the media found there.
    if (media !== undefined && known === undefined) await this.describePage(tabId).catch(() => undefined);
    const meta = this.session.discovered.get(tabId)?.meta;
    if (media !== undefined && meta !== undefined) return { media, meta };
    this.addNotification({
      type: "download_error",
      timestamp: this.now(),
      details: "This media is no longer on the page. Reload the page and try again.",
    });
    await this.publish();
    return undefined;
  }

  /**
   * The hash of an item can change while it is being downloaded, so this looks at the downloads
   * themselves. A separate list of hashes kept the first one for good, and the next click on that
   * media did nothing.
   */
  private isDownloading(hash: string): boolean {
    return [...this.session.downloading.values()].some(({ media }) => media.hash === hash);
  }

  /**
   * Start a download for a resolved item. The context menu calls this directly: its click already
   * carries the item hash, so it resolves the item and skips the addressed message path.
   */
  private async startDownloadFor(
    media: MediaItem,
    meta: TabMeta,
    selection: DownloadSelection = {},
  ): Promise<void> {
    if (this.isDownloading(media.hash)) return;
    if (media.type === "mpd_playlist") {
      this.addNotification({
        type: "download_error",
        timestamp: this.now(),
        details: "DASH downloads are not supported yet",
        media_type: media.type,
      });
      await this.publish();
      return;
    }
    if (media.has_drm) {
      this.addNotification({
        type: "download_error",
        timestamp: this.now(),
        media_type: media.type,
        has_drm: true,
      });
      await this.publish();
      return;
    }
    if (media.encryption !== undefined && selection.requestedSource !== "hls") {
      this.addNotification({
        type: "download_error",
        timestamp: this.now(),
        details: encryptedMediaMessage(media.encryption),
        media_type: media.type,
      });
      await this.publish();
      return;
    }
    let downloadMedia = media;
    let preferredEntry = selection.preferredEntry;
    let preferredQuality = this.settings.preferred_quality ?? undefined;
    if (selection.requestedSource === "hls" && media.hls_url !== undefined) {
      // The quality menu lists the direct renditions. Carry the chosen height over, because the
      // HLS playlist has its own list that is only known once the worker has read it.
      if (preferredEntry !== undefined) {
        preferredQuality = media.playlist?.[preferredEntry]?.quality.size?.height ?? preferredQuality;
        preferredEntry = undefined;
      }
      const { playlist: _playlist, extension: _extension, libav_demuxer: _libav, ...rest } = media;
      downloadMedia = {
        ...rest,
        type: "m3u8",
        master_url: media.hls_url,
        url: media.hls_url,
        demuxer: media.demuxer ?? "mp4",
      };
    }
    const built = buildPlan({
      media: downloadMedia,
      meta,
      audioOnly: meta.default_action === "download_audio",
      preferredAudioStrategy: this.settings.preferred_audio_strategy,
      preferredAudioLanguages: this.settings.preferred_audio_languages,
      preferredAvMuxer: this.settings.preferred_av_muxer,
      downloadDirectory: this.settings.download_directory,
      carryGetParams: deriveCarryGetParams(this.settings.remote_behaviours, downloadMedia),
      subtitleLanguages: this.settings.subtitle_languages,
      youtubeThrottle: this.settings.youtube_throttle,
      downloadIdFactory: this.downloadIdFactory,
      ...(preferredQuality !== undefined ? { preferredQuality } : {}),
      ...(preferredEntry !== undefined ? { preferredEntry } : {}),
    });
    if (isErr(built)) {
      this.addNotification({ type: "download_error", timestamp: this.now(), details: built.error });
      await this.publish();
      return;
    }
    let plan: DownloadPlan = built.value;
    if (selection.requestedFormat !== undefined) {
      plan = applyOutputFormat(plan, selection.requestedFormat);
    }
    const invalid = validateDownloadPlan(plan);
    if (invalid !== undefined) {
      this.addNotification({ type: "download_error", timestamp: this.now(), details: invalid });
      await this.publish();
      return;
    }
    this.session.downloading.set(plan.download_id, {
      bitrate: 0,
      status: "queuing",
      download_args: plan,
      media: downloadMedia,
      meta,
    });
    await this.publish();
    const connectionKey =
      plan.strategy === "http_audio_video_one_source" ||
      plan.strategy === "http_audio_video_one_source_jsfetch"
        ? focusKey(plan.url.href)
        : undefined;
    const abort = new AbortController();
    this.transferAborts.set(plan.download_id, abort);
    try {
      const outcome = await this.queue
        .queueTask(
          () => this.executeDownload(plan, downloadMedia, meta, abort.signal),
          plan.download_id,
          plan.is_youtube,
          connectionKey,
        )
        // Whatever went wrong, the row must not stay "downloading" for ever.
        .catch((error: unknown): Result<TransferOutcome, string> => ({ tag: "Err", error: workerErrorMessage(error) }));
      await this.finishDownload(plan, downloadMedia, meta, outcome);
    } finally {
      this.transferAborts.delete(plan.download_id);
    }
  }

  private abortDownload(downloadId: string): void {
    const entry = this.session.downloading.get(downloadId);
    if (entry) {
      entry.status = "finalizing";
      this.userCancelled.add(downloadId);
      console.info("[media-downloader] download cancelled by the user", downloadId);
      // The page may currently be feeding the relay; close it so its next chunk is rejected.
      this.relay.stop(downloadId);
      // A save already handed to the browser is stopped at the browser level.
      this.saver.cancel(downloadId);
    }
    // A transfer the service drives itself (bounded ranges) has no worker entry to abort.
    this.transferAborts.get(downloadId)?.abort();
    if (!this.queue.cancelPendingTask(downloadId)) this.worker.abort(downloadId);
    void this.publish();
  }

  /**
   * Release or restore matching page playback around a coordinated direct retry. Only the tab that
   * reported the media is asked: it is the one playing it, and other tabs have no business
   * learning what is being downloaded.
   */
  private async coordinateDirectPlayback(
    plan: DownloadPlan,
    tabId: number | undefined,
    action: "release" | "restore",
  ): Promise<number> {
    if (
      tabId === undefined ||
      (plan.strategy !== "http_audio_video_one_source" &&
        plan.strategy !== "http_audio_video_one_source_jsfetch")
    ) {
      return 0;
    }
    const operation = action === "release" ? releaseMatchingMedia : restoreMatchingMedia;
    const counts = await this.gateway.scripting
      .executeInAllFrames(tabId, operation, [plan.url.href])
      .catch(() => []);
    const affected = counts.reduce<number>(
      (sum, count) => sum + (typeof count === "number" && Number.isFinite(count) ? count : 0),
      0,
    );
    console.info(
      `[media-downloader] playback coordination ${action}d ${affected} matching media element(s)`,
    );
    if (action === "release" && affected > 0) {
      // Let the load() abort settle before the worker opens its competing request.
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return affected;
  }

  private async executeDownload(
    plan: DownloadPlan,
    media: MediaItem,
    meta: TabMeta,
    signal: AbortSignal,
  ): Promise<Result<TransferOutcome, string>> {
    const first = await this.executeDownloadAttempt(plan, media, meta, signal);
    if (signal.aborted || first.tag === "Ok" || !/\bhttp 429\b/u.test(first.error)) return first;

    // A direct 429 can mean that page playback already holds the server's sole connection.
    // Retry once only after an actual matching element has been unloaded; never add blind retries.
    const released = await this.coordinateDirectPlayback(plan, meta.tab_id, "release");
    if (released === 0) return first;
    try {
      return await this.executeDownloadAttempt(plan, media, meta, signal);
    } finally {
      await this.coordinateDirectPlayback(plan, meta.tab_id, "restore");
    }
  }

  private async executeDownloadAttempt(
    plan: DownloadPlan,
    media: MediaItem,
    meta: TabMeta,
    signal: AbortSignal,
  ): Promise<Result<TransferOutcome, string>> {
    // The cancel may have landed while the queue or the 429 retry window was still waiting.
    if (signal.aborted) {
      return {
        tag: "Ok",
        value: {
          download_id: plan.download_id,
          ending_reason: userAbortReason(),
          aborted_no_partial: true,
        } as TransferOutcome,
      };
    }
    const entry = this.session.downloading.get(plan.download_id);
    if (entry) entry.status = "downloading";
    await this.publish();
    let outcome: TransferOutcome | undefined;
    // Sniffed requests report only the initiator origin. Prefer the tab URL when it is the same
    // origin, because a same-origin page fetch carries its full URL as Referer.
    const pageUrl =
      media.initiator !== undefined &&
      (media.initiator.pathname !== "/" ||
        media.initiator.search !== "" ||
        media.initiator.hash !== "" ||
        meta.url === undefined ||
        meta.url.origin !== media.initiator.origin)
        ? media.initiator.href
        : meta.url?.href;
    const ruleIds = await this.headerReplay.apply(plan, {
      ...(meta.tab_id !== undefined ? { tabId: meta.tab_id } : {}),
      ...(media.initiator !== undefined ? { initiator: media.initiator.origin } : {}),
      ...(pageUrl !== undefined ? { pageUrl } : {}),
    });
    /** Hosts whose requests carry the page's headers, or will once the promise settles. */
    const dressed = new Map([plan.url, plan.url_audio].flatMap((url) => (url ? [[url.origin, Promise.resolve()]] : [])));
    this.headerHosts.set(plan.download_id, async (url) => {
      if (!dressed.has(url.origin)) {
        dressed.set(
          url.origin,
          this.headerReplay.extend(url, pageUrl).then((ids) => void ruleIds.push(...ids)),
        );
      }
      await dressed.get(url.origin);
    });
    let failure: string | undefined;
    let failRace: ((error: Error) => void) | undefined;
    /**
     * The transfer budget is silence, not wall-clock: every progress report re-arms the window.
     * A hung fetch or a dead worker reports nothing and gets torn down; a slow-but-healthy
     * download (huge rendition, slow CDN, long remux) keeps running as long as it keeps
     * reporting. The per-download controller stops service-owned range fetches and their
     * staging; the worker is asked to stop its own download.
     */
    const silence = new SilenceTimer(this.transferDeadlineMs, () => {
      console.warn("[media-downloader] transfer stopped: no progress; aborting");
      this.transferAborts.get(plan.download_id)?.abort();
      this.worker.cancel(plan.download_id);
      this.worker.abort(plan.download_id);
      failRace?.(new Error("transfer timed out"));
    });
    const startDeadline = (): Promise<never> =>
      new Promise<never>((_, reject) => {
        failRace = reject;
      });
    this.transferTouches.set(plan.download_id, () => silence.touch());
    try {
      if (
        plan.is_youtube &&
        plan.url_audio === undefined &&
        !/^(m3u8|mpd)_/u.test(plan.strategy) &&
        isRangeBoundCdn(plan.url)
      ) {
        const ranged = await Promise.race([
          this.relay.fetchInRanges(plan, signal),
          startDeadline(),
        ]);
        if (isErr(ranged)) {
          failure = ranged.error;
        } else {
          outcome = ranged.value;
        }
      } else {
        outcome = await Promise.race([
          this.worker.download(plan, (progress) => this.onProgress(plan.download_id, progress)),
          startDeadline(),
        ]);
      }
    } catch (error) {
      failure = workerErrorMessage(error);
    } finally {
      silence.stop();
      this.transferTouches.delete(plan.download_id);
      this.headerHosts.delete(plan.download_id);
      await Promise.all(dressed.values());
      await this.headerReplay.remove(ruleIds);
    }

    // A user cancel is not a transfer failure: the queue, the worker, or a relay teardown can
    // report it as an error.
    const userAborted = (): boolean =>
      this.userCancelled.has(plan.download_id) ||
      failure === "user_abort" ||
      outcome?.ending_reason?.user_abort === true;
    const abortedOutcome = (): Result<TransferOutcome, string> => ({
      tag: "Ok",
      value: {
        download_id: plan.download_id,
        ending_reason: userAbortReason(),
        aborted_no_partial: true,
      } as TransferOutcome,
    });

    if (failure !== undefined && !userAborted()) {
      // A silence teardown means the transfer reported nothing at all: rerunning it through the
      // page context would just wait the same window out again, and a page has no other connection
      // than the one that was waited for in vain. A file that has arrived and could not be converted
      // will not be another one, either. Other failures keep the retry.
      const hasArrived = this.session.downloading.get(plan.download_id)?.status === "finalizing";
      const isPointless = hasArrived || failure === "transfer timed out" || failure.includes(CONNECTION_LOST);
      const retryThroughPage =
        !isPointless &&
        meta.tab_id !== undefined &&
        isPageRelayEligible(plan) &&
        (plan.is_youtube || /http (401|403|416)/u.test(failure));
      if (retryThroughPage) {
        console.info("[media-downloader] relaying transfer through the page context", failure);
        const relayed = await this.relay.fetchInPage(plan, meta.tab_id as number, media.frame_id ?? 0);
        if (isErr(relayed)) {
          // A cancel tears the relay down with an error; it is still the user's abort.
          if (this.userCancelled.has(plan.download_id)) return abortedOutcome();
          return { tag: "Err", error: relayed.error };
        }
        outcome = relayed.value;
      } else {
        return { tag: "Err", error: failure };
      }
    }

    // user abort is not an error
    if (userAborted()) {
      if (outcome?.internal_bloburl !== undefined) {
        this.worker.revokeBlobUrl(outcome.internal_bloburl);
        if (outcome.internal_filename !== undefined) {
          const root = await this.opfsRoot().catch(() => undefined);
          if (root) await removeStagedFile(root, outcome.internal_filename).catch(() => undefined);
        }
      }
      return abortedOutcome();
    }

    if (outcome === undefined) return { tag: "Err", error: "transfer produced no outcome" };
    if (outcome.aborted_no_partial) return { tag: "Ok", value: outcome };
    if (!outcome.internal_bloburl) return { tag: "Err", error: "No blob provided" };
    const saved = await this.saver.save(plan, outcome, () => this.userCancelled.has(plan.download_id));
    if (outcome.internal_filename !== undefined) {
      const root = await this.opfsRoot().catch(() => undefined);
      if (root) await removeStagedFile(root, outcome.internal_filename).catch(() => undefined);
    }
    this.worker.revokeBlobUrl(outcome.internal_bloburl);
    // A cancel is not a failure: the same silent ending the transfer phase produces.
    if (isErr(saved) && saved.error.user_abort) return abortedOutcome();
    if (isErr(saved)) return { tag: "Err", error: saved.error.message ?? "download failed" };
    if (this.userCancelled.has(plan.download_id)) return abortedOutcome();
    return { tag: "Ok", value: { ...outcome, ...saved.value } };
  }

  /** Tell the worker where its redirected request may go on, ready to be requested. */
  private async nextStop(downloadId: string, mark: string): Promise<RedirectStep> {
    const step = await this.redirects.next(mark);
    if (step.kind === "next") await this.headerHosts.get(downloadId)?.(new URL(step.url));
    return step;
  }

  /** The parts of a stream often come from other servers than its playlist. */
  private async prepareHosts(downloadId: string, origins: readonly string[]): Promise<void> {
    const dress = this.headerHosts.get(downloadId);
    const urls = origins.map(safeUrl).filter((url) => url !== undefined && /^https?:$/u.test(url.protocol));
    await Promise.all(urls.map((url) => dress?.(url as URL)));
  }

  /** Remember a URL the browser actually requested in a tab (bounded, per-tab). */
  private rememberObservedRequest(tabId: number, url: URL): void {
    if (tabId < 0 || url.href.length > MAX_CAPTURED_URL_LENGTH) return;
    let seen = this.observedRequests.get(tabId);
    if (seen === undefined) {
      seen = new Map();
      this.observedRequests.set(tabId, seen);
    }
    const key = observedRequestKey(url);
    seen.delete(key);
    seen.set(key, this.now());
    // A page can stay open for days, and it is the newest requests that lead to new media.
    for (const oldest of seen.keys()) {
      if (seen.size <= MAX_OBSERVED_REQUESTS) break;
      seen.delete(oldest);
    }
  }

  private onProgress(downloadId: string, progress: DownloadProgress): void {
    // Raw reports are the liveness channel: every arrival re-arms that transfer's silence window.
    this.transferTouches.get(downloadId)?.();
    const entry = this.session.downloading.get(downloadId);
    if (!entry) return;
    const now = this.now();
    if (progress.status === "downloading") {
      // Producers can emit at chunk rate (the browser-side ranged loop used to); the panel and the
      // session only need the documented 2 Hz, so drop anything that arrives early.
      const last = this.lastProgressEmitAt.get(downloadId);
      const known = progress.percent?.is_known === true;
      if (
        last !== undefined &&
        progress.waiting === undefined &&
        now - last < PROGRESS_INTERVAL_MS &&
        !(known && this.lastProgressWasKnown.get(downloadId) !== true)
      ) {
        return;
      }
      this.lastProgressEmitAt.set(downloadId, now);
      if (progress.waiting === undefined) this.lastProgressWasKnown.set(downloadId, known);
    }
    const { waiting } = entry;
    applyDownloadProgress(entry, progress, now);
    // Nothing else may follow for minutes, so this must not fall victim to the panel's rate limit.
    if (entry.waiting !== waiting) void this.publish();
    else this.publisher.progress();
  }

  private async finishDownload(
    plan: DownloadPlan,
    media: MediaItem,
    meta: TabMeta,
    outcome: Result<TransferOutcome, string>,
  ): Promise<void> {
    this.session.downloading.delete(plan.download_id);
    this.lastProgressEmitAt.delete(plan.download_id);
    this.lastProgressWasKnown.delete(plan.download_id);
    this.userCancelled.delete(plan.download_id);
    if (isErr(outcome)) {
      console.warn("[media-downloader] download failed", outcome.error, composeFilename(plan));
      const isRefused = /\bhttp 40[13]\b/iu.test(outcome.error);
      this.addNotification({
        type: "download_error",
        timestamp: this.now(),
        details:
          isRefused && media.lacks_credentials === true
            ? "The sign-in for this media is not known any more. Reload the page and try again."
            : outcome.error,
        media_type: media.type,
      });
      await this.publish();
      return;
    }
    if (outcome.value.aborted_no_partial) {
      await this.publish();
      return;
    }
    // The panel's notification list and status bar are the persistent record of the download's
    // outcome: the desktop toast exists only when it is enabled and only at this moment, so the
    // success must be recorded here the same way failures are.
    const report = reportFinished(plan, outcome.value);
    this.addNotification({ ...report.notification, timestamp: this.now() });
    const desktopNotification = meta.incognito
      ? this.settings.show_desktop_notifications_private
      : this.settings.show_desktop_notifications;
    if (desktopNotification) {
      await this.gateway.notifications
        .create(plan.download_id, {
          type: "basic",
          title: report.title,
          message:
            outcome.value.incomplete === undefined
              ? (outcome.value.path ?? report.notification.message ?? "")
              : (report.notification.message ?? ""),
          iconUrl: this.gateway.runtime.getUrl("/bitmaps/icon-128.png"),
        })
        .catch(() => undefined);
    }
    const record: DownloadedRecord = {
      downloaded_id: `ded_${crypto.randomUUID()}`,
      path: outcome.value.path ?? "",
      browser_download_id: outcome.value.browser_download_id ?? -1,
      media_hash: media.hash,
      download_timestamp: this.now(),
      origin_url: meta.url?.href ?? null,
      origin_favicon_url: meta.favicon_url?.href ?? null,
      has_drm: media.has_drm ?? false,
      ...(plan.save_as ? {} : { subdir: plan.subdir }),
    };
    this.session.transient_history.push(record);
    if (this.session.transient_history.length > 99) {
      this.session.transient_history.splice(0, this.session.transient_history.length - 99);
    }
    // Private windows leave no trace on disk.
    if (this.settings.history_days > 0 && !meta.incognito) {
      this.settings.downloaded.set(record.downloaded_id, record as never);
    }
    pruneDownloadHistory(this.settings, this.now());
    this.settings.successful_downloads_count += 1;
    this.settings.lsd = this.now();
    await this.persistSettings();
    await this.publish();
  }

  /**
   * Record an event for the panel and the badge. A repeat replaces its older twin instead of being
   * dropped: the status bar shows the newest record, so a download that failed the same way twice
   * used to leave whatever had finished in between ("Download complete") on display.
   */
  private addNotification(record: NotificationRecord): void {
    const { notifications } = this.session;
    for (const [id, existing] of notifications) {
      if (
        existing.type === record.type &&
        existing.details === record.details &&
        existing.message === record.message
      ) {
        notifications.delete(id);
      }
    }
    notifications.set(`notification_${crypto.randomUUID()}`, record);
    for (const id of [...notifications.keys()].slice(0, -MAX_NOTIFICATIONS)) notifications.delete(id);
  }

  /**
   * A panel is showing the current records: they no longer count as news on the badge, and what an
   * already closed panel has shown is done with. True when anything changed.
   */
  private noteNotificationsSeen(instance: string): boolean {
    const now = this.now();
    this.panelPolls.set(instance, now);
    for (const [panel, at] of this.panelPolls) if (now - at > PANEL_ALIVE_MS) this.panelPolls.delete(panel);
    let changed = false;
    for (const [id, record] of this.session.notifications) {
      if (record.seen_by === undefined) {
        record.seen_by = instance;
        changed = true;
      } else if (!this.panelPolls.has(record.seen_by)) {
        this.session.notifications.delete(id);
        changed = true;
      } else {
        record.seen_by = instance; // on display here as well; it now lives as long as this panel
      }
    }
    return changed;
  }

  /**
   * Report downloads whose owning worker lifetime is gone. They are no longer in the active map,
   * so the panel learns about them through notifications instead of a live progress line.
   */
  private reportInterruptedDownloads(entries: readonly DownloadingEntry[]): void {
    for (const entry of entries) {
      this.addNotification({
        type: "download_interrupted",
        timestamp: this.now(),
        message: interruptedDownloadName(entry),
        ...(entry.media?.type !== undefined ? { media_type: entry.media.type } : {}),
      });
    }
    if (entries.length > 0) {
      console.info(
        "[media-downloader] reported",
        entries.length,
        "download(s) interrupted by a worker restart",
      );
    }
  }

  private sendToContent(envelope: Envelope): void {
    void this.gateway.runtime.sendToService(envelope).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Context menus
  // -------------------------------------------------------------------------

  /** Menu items for the tab whose media the menu lists (none without an active tab). */
  private contextMenuItems(): ContextMenuItem[] {
    if (!this.settings.use_context_menu) return [];
    const tabId = this.session.current_win_tab.tab_id;
    if (tabId === undefined) return [];
    return composeContextMenuItems({
      media: this.engine.mediaForTab(tabId),
      meta: this.session.discovered.get(tabId)?.meta,
    });
  }

}

/** Parse a browser-supplied URL; malformed strings are simply not remembered. */
function safeUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/** The per-page-load nonce a panel attaches to its snapshot poll. */
function panelInstanceOf(data: unknown): string | null {
  if (data === null || typeof data !== "object") return null;
  const instance = (data as { instance?: unknown }).instance;
  return typeof instance === "string" && instance.length > 0 ? instance : null;
}
/** Requests remembered per tab. */
const MAX_OBSERVED_REQUESTS = 1_000;

/** Records kept for the panel; it shows the newest one. */
const MAX_NOTIFICATIONS = 50;

/** Panels poll every 2 s; one that has been silent this long is closed. */
const PANEL_ALIVE_MS = 6_000;

/** Overall transfer deadline (direct + relay staging). */
const TRANSFER_DEADLINE_MS = 30 * 60 * 1000;

/** The behaviour ruleset is optional; give up well before Chrome stops a worker over a slow fetch. */
const RULESET_TIMEOUT_MS = 15_000;

/** Best-effort URL for logs: direct items keep it in playlist[0].av.video, manifests in url/master_url. */
function mediaUrl(item: MediaItem): string {
  const video = item.playlist?.[0]?.av?.video;
  return (
    item.url?.href ??
    item.master_url?.href ??
    (video ? video.href : "")
  );
}

/**
 * Whether the captured query string must be carried onto every segment request
 * (`CARRY_GET_PARAM_WEBSITES`, evidence 02 D26 / 03 F7). Derived from the manifest host when
 * known, else the page host.
 */
export function deriveCarryGetParams(
  behaviours: Behaviours,
  media: Pick<MediaItem, "master_url" | "initiator">,
): boolean {
  const host = media.master_url?.hostname ?? media.initiator?.hostname;
  if (host === undefined) return false;
  return isFlagEnabled(behaviours, "CARRY_GET_PARAM_WEBSITES", host);
}

/** Entry point used by `boot.ts`. */
export function createMediaDownloaderService(options: ServiceWorkerOptions): MediaDownloaderService {
  return new MediaDownloaderService(options);
}

export {
  applyDownloadProgress,
  reconcileRestoredSession,
  redactSessionForStorage,
  validateDownloadPlan,
  userAbortReason,
  httpFailureReason,
  otherFailureReason,
  buildDownloadRequest,
  composeFilename,
  normalizeHeaderReplayUrl,
};
export type { ContextMenuItem, DownloadingEntry, SessionState, TabInfo };
export type { DownloadedRecord, NotificationRecord, ReconciledSession, TabDiscovered } from "./session-state.js";
