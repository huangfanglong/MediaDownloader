import type { TabMeta } from "../core/types.js";
import { loadSmartnaming, materializeRule, selectRule } from "../naming/rules.js";
import { effectiveDefaultAction, type PersistentSettings } from "../settings/local.js";
import type { BrowserGateway } from "./gateways.js";

/**
 * Apply changed naming settings to details that were collected before; false when nothing about the
 * names changed. Folder and template take effect at once. Only a page element that the old rule did
 * not name stays empty until the page has been asked again.
 */
export function renameTabMeta(meta: TabMeta, previous: PersistentSettings, next: PersistentSettings): boolean {
  if (
    next.download_directory === previous.download_directory &&
    next.smartnaming.source === previous.smartnaming.source
  ) {
    return false;
  }
  const ruleOf = (settings: PersistentSettings): ReturnType<typeof selectRule> =>
    selectRule(loadSmartnaming(settings.smartnaming.source), meta.url?.href);
  const selected = ruleOf(next);
  const known = ruleOf(previous).selector === selected.selector ? meta.smartnaming_rule.selector : null;
  meta.smartnaming_rule = materializeRule(selected, known, next.download_directory);
  return true;
}

/**
 * Details that were collected again, on top of what is known already. A page that could not be asked
 * (it crashed, is frozen or shows an error) comes back without a title or element text, and that
 * says nothing against the ones it gave before.
 */
export function refreshedTabMeta(known: TabMeta, fresh: TabMeta): TabMeta {
  const selector = fresh.smartnaming_rule.selector ?? known.smartnaming_rule.selector;
  return { ...known, ...fresh, smartnaming_rule: { ...fresh.smartnaming_rule, selector } };
}

/** Capture page title/thumbnail and the smart-naming rule for a tab; undefined when it is gone. */
export async function collectTabMeta(
  gateway: Pick<BrowserGateway, "tabs" | "scripting">,
  settings: PersistentSettings,
  tabId: number,
): Promise<TabMeta | undefined> {
  const tab = await gateway.tabs.get(tabId);
  if (!tab?.url) return undefined;
  const selected = selectRule(loadSmartnaming(settings.smartnaming.source), tab.url);
  let selectorValue: string | null = null;
  if (selected.selector) {
    selectorValue =
      (await gateway.scripting
        .executeInTab(
          tabId,
          (selector: string) => document.querySelector(selector)?.textContent ?? null,
          [selected.selector],
        )
        .catch(() => null)) ?? null;
  }
  // NOTE: the injected function is serialised; it must not reference module imports.
  const metadata = await gateway.scripting
    .executeInTab(
      tabId,
      (forceDocTitle: boolean) => {
        const candidates: Array<{ selector: string; attribute: string }> = [
          { selector: "#vp-preview", attribute: "data-thumb" },
          { selector: "video", attribute: "poster" },
          { selector: "meta[name*=':image' i], meta[property*=':image' i]", attribute: "content" },
          { selector: "link[rel='image_src'], link[rel='thumbnail'], link[as='image']", attribute: 'href' },
        ];
        let thumbnail: string | undefined;
        for (const candidate of candidates) {
          for (const element of Array.from(document.querySelectorAll(candidate.selector))) {
            const value = element.getAttribute(candidate.attribute);
            if (typeof value === "string" && value.length > 0) {
              thumbnail = value;
              break;
            }
          }
          if (thumbnail) break;
        }
        let title: string | undefined = document.title || undefined;
        if (!forceDocTitle || !title) {
          const metaTitle = document.querySelector("meta[name*=':title' i], meta[property*=':title' i]");
          const content = metaTitle?.getAttribute("content");
          if (content) title = content;
        }
        return { title, thumbnail };
      },
      [selected.force_doc_title],
    )
    .catch(() => undefined);
  const smartnamingRule = materializeRule(selected, selectorValue, settings.download_directory);
  const optionalUrl = (raw: unknown, base?: string): URL | undefined => {
    if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
    try {
      return base === undefined ? new URL(raw) : new URL(raw, base);
    } catch {
      return undefined;
    }
  };
  const pageUrl = optionalUrl(tab.url);
  const thumbnailUrl = optionalUrl(metadata?.thumbnail, tab.url);
  const faviconUrl = optionalUrl(tab.favIconUrl, tab.url);
  return {
    incognito: tab.incognito ?? false,
    tab_id: tabId,
    default_action: effectiveDefaultAction(settings, tab.url),
    smartnaming_rule: smartnamingRule,
    ...(typeof metadata?.title === "string" ? { title: metadata.title } : {}),
    ...(pageUrl ? { url: pageUrl } : {}),
    ...(faviconUrl ? { favicon_url: faviconUrl } : {}),
    ...(thumbnailUrl ? { thumbnail_url: thumbnailUrl } : {}),
  };
}
