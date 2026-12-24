/**
 * The panel's settings section.
 *
 * Every control sends its one change at once and shows the value the service reports back, so what
 * is on screen is what is stored. Text the service would refuse is checked here first, with the
 * same functions, because a refused change is otherwise silent.
 */
import { compileSmartnaming, validateDirectory } from "../../naming/rules.js";
import {
  MSG,
  makeContentToServiceEnvelope,
  type MessageEnvelope,
  type ContentToServiceName,
  type MutSettingsPayload,
} from "../../protocol/messages.js";
import type { PanelSettings } from "../panel-snapshot.js";

const MAX_PARALLEL = 10;

export interface SettingsView {
  /** Show the stored values; a control the user is editing is left alone. */
  update(settings: PanelSettings): void;
}

export function mountSettingsView(
  send: (envelope: MessageEnvelope<ContentToServiceName>) => void,
): SettingsView {
  const get = <Element extends HTMLElement>(id: string): Element | null =>
    document.getElementById(id) as Element | null;
  const section = get<HTMLElement>("settings");
  const toggle = get<HTMLButtonElement>("settings-toggle");
  const quality = get<HTMLSelectElement>("set-quality");
  const container = get<HTMLSelectElement>("set-container");
  const folder = get<HTMLInputElement>("set-folder");
  const folderError = get<HTMLElement>("set-folder-error");
  const parallel = get<HTMLSelectElement>("set-parallel");
  const audio = get<HTMLSelectElement>("set-audio");
  const languages = get<HTMLInputElement>("set-languages");
  const languagesRow = get<HTMLElement>("set-languages-row");
  const throttle = get<HTMLInputElement>("set-youtube-throttle");
  const notify = get<HTMLInputElement>("set-notify");
  const notifyPrivate = get<HTMLInputElement>("set-notify-private");
  const menu = get<HTMLInputElement>("set-menu");
  const naming = get<HTMLTextAreaElement>("set-naming");
  const namingError = get<HTMLElement>("set-naming-error");
  const namingSave = get<HTMLButtonElement>("set-naming-save");

  let storedLanguages = "";
  let shownNaming: string | undefined;

  const change = (payload: MutSettingsPayload): void =>
    send(makeContentToServiceEnvelope(MSG.contentToService.MutSettings, payload));
  const showError = (element: HTMLElement | null, message: string | undefined): void => {
    if (element === null) return;
    element.textContent = message ?? "";
    element.hidden = message === undefined;
  };

  for (let count = 1; count <= MAX_PARALLEL; count += 1) {
    parallel?.append(new Option(String(count), String(count)));
  }

  toggle?.addEventListener("click", () => {
    if (section === null) return;
    section.hidden = !section.hidden;
    toggle.setAttribute("aria-expanded", String(!section.hidden));
  });
  quality?.addEventListener("change", () =>
    change({ preferred_quality: quality.value === "" ? null : Number(quality.value) }),
  );
  container?.addEventListener("change", () =>
    change({ always_download_as_mkv: container.value === "mkv" }),
  );
  folder?.addEventListener("change", () => {
    const wanted = folder.value.trim().replace(/\\/gu, "/");
    const checked = validateDirectory(wanted);
    showError(folderError, checked.tag === "Err" ? checked.error : undefined);
    if (checked.tag === "Ok") change({ download_directory: wanted });
  });
  parallel?.addEventListener("change", () =>
    change({ max_concurrent_downloads: Number(parallel.value) }),
  );
  audio?.addEventListener("change", () => {
    if (languagesRow !== null) languagesRow.hidden = audio.value !== "user_language";
    change({
      preferred_audio_strategy: audio.value === "user_language" ? "user_language" : "original",
    });
  });
  languages?.addEventListener("change", () => {
    const wanted = languages.value.split(/[\s,;]+/u).filter((language) => language.length > 0);
    // The service keeps the old list when it gets an empty one, so show that list again.
    if (wanted.length === 0) languages.value = storedLanguages;
    else change({ preferred_audio_languages: wanted });
  });
  throttle?.addEventListener("change", () => change({ youtube_throttle: throttle.checked }));
  notify?.addEventListener("change", () => change({ show_desktop_notifications: notify.checked }));
  notifyPrivate?.addEventListener("change", () =>
    change({ show_desktop_notifications_private: notifyPrivate.checked }),
  );
  menu?.addEventListener("change", () => change({ use_context_menu: menu.checked }));
  namingSave?.addEventListener("click", () => {
    const source = naming?.value.trim() ?? "";
    const checked = source === "" ? undefined : compileSmartnaming(source);
    showError(namingError, checked?.tag === "Err" ? checked.error : undefined);
    if (checked?.tag === "Err") return;
    send(
      makeContentToServiceEnvelope(
        MSG.contentToService.UpdateSmartnaming,
        source === "" ? null : source,
      ),
    );
  });

  return {
    update(settings) {
      const set = (control: HTMLInputElement | HTMLSelectElement | null, value: string): void => {
        if (control !== null && control !== document.activeElement) control.value = value;
      };
      const check = (control: HTMLInputElement | null, value: boolean): void => {
        if (control !== null) control.checked = value;
      };
      set(quality, settings.preferred_quality === null ? "" : String(settings.preferred_quality));
      set(container, settings.preferred_av_muxer);
      if (folderError?.hidden !== false) set(folder, settings.download_directory.replace(/\/$/u, ""));
      set(parallel, String(Math.min(MAX_PARALLEL, settings.max_concurrent_downloads)));
      set(audio, settings.preferred_audio_strategy);
      storedLanguages = settings.preferred_audio_languages.join(", ");
      set(languages, storedLanguages);
      if (languagesRow !== null && audio !== document.activeElement) {
        languagesRow.hidden = settings.preferred_audio_strategy !== "user_language";
      }
      check(throttle, settings.youtube_throttle);
      check(notify, settings.show_desktop_notifications);
      check(notifyPrivate, settings.show_desktop_notifications_private);
      check(menu, settings.use_context_menu);
      // Rules are saved with a button, so an unsaved draft must survive the regular updates.
      if (naming !== null && settings.naming_rules !== shownNaming) {
        shownNaming = settings.naming_rules;
        naming.value = settings.naming_rules;
      }
    },
  };
}
