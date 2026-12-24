/**
 * What the browser shows outside the panel: the toolbar badge and the context menu.
 *
 * Both are projections of service state that are applied on every publish. Each remembers what it
 * applied last, because the browser calls are IPC and a publish rarely changes either.
 */
import { computeBadge, type BadgeBackgroundColor, type BadgeCounts } from "./badge.js";
import { contextMenuSignature, type ContextMenuItem } from "./context-menu.js";
import type { BrowserGateway } from "./gateways.js";

export class Toolbar {
  private lastBadgeText?: string;
  private lastBadgeBackground?: string;
  private lastBadgeTextColor?: string;
  /** Last menu projection applied to the browser; undefined until this worker applies one. */
  private appliedMenu: string | undefined;
  /** Serialises menu rebuilds so a `removeAll`/`create` pair cannot interleave with another. */
  private menuTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly gateway: Pick<BrowserGateway, "action" | "contextMenus">,
    /** Current menu content; read again right before it is applied. */
    private readonly menuItems: () => ContextMenuItem[],
  ) {}

  async showBadge(counts: BadgeCounts): Promise<void> {
    const badge = computeBadge(counts);
    if (badge.text !== this.lastBadgeText) {
      this.lastBadgeText = badge.text;
      await this.gateway.action.setBadgeText({ text: badge.text }).catch(() => undefined);
    }
    const background = badgeBackgroundKey(badge.backgroundColor);
    if (background !== undefined && background !== this.lastBadgeBackground) {
      this.lastBadgeBackground = background;
      await this.gateway.action
        .setBadgeBackgroundColor({ color: badge.backgroundColor as BadgeBackgroundColor })
        .catch(() => undefined);
    }
    const textColor = badge.text === "" ? undefined : badge.textColor ?? "white";
    if (textColor !== undefined && textColor !== this.lastBadgeTextColor) {
      this.lastBadgeTextColor = textColor;
      await this.gateway.action.setBadgeTextColor({ color: textColor }).catch(() => undefined);
    }
  }

  /**
   * Project the menu (a pure function of the active tab's discovered media) onto the browser.
   * It is re-derived from every structural publish instead of being built once at boot, when the
   * in-memory registry is necessarily still empty. Rebuilds are signature-gated and serialised so
   * concurrent publishes cannot interleave `removeAll`/`create` calls.
   */
  async showMenu(): Promise<void> {
    if (contextMenuSignature(this.menuItems()) === this.appliedMenu) return;
    this.menuTail = this.menuTail
      .then(() => this.applyMenu())
      .catch((error: unknown) => {
        // Menu APIs must never break state publishing; the next publish retries.
        console.warn("[media-downloader] context menu refresh failed", error);
      });
    await this.menuTail;
  }

  /** Apply the latest projection; re-reads state so a burst of publishes collapses to the newest. */
  private async applyMenu(): Promise<void> {
    const items = this.menuItems();
    const signature = contextMenuSignature(items);
    if (signature === this.appliedMenu) return;
    await this.gateway.contextMenus.removeAll().catch(() => undefined);
    for (const item of items) this.gateway.contextMenus.create(item as unknown as Record<string, unknown>);
    this.appliedMenu = signature;
  }
}

/** Compare badge colours by value: notification red arrives as a fresh array every publish. */
function badgeBackgroundKey(color: BadgeBackgroundColor | undefined): string | undefined {
  if (color === undefined) return undefined;
  return Array.isArray(color) ? color.join(",") : color;
}
