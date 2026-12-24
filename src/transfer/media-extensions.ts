/**
 * Media container extensions the transfer layer can name and save.
 *
 * One list for the name normaliser (`save.ts`), the byte sniffer (`sniff.ts`), the plan validator
 * and the discovery layer. Every list that was kept apart ended up refusing files another layer had
 * already offered: Ogg, FLAC, AAC, AVI, MPEG, WMV and 3GP rows were shown in the panel and then
 * failed with "Unsupported output extension".
 */
import { KNOWN_MEDIA_FILE_EXTENSIONS } from "../discovery/classify.js";

export const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set(KNOWN_MEDIA_FILE_EXTENSIONS);

/** True when `extension` (without a leading dot, any case) names a saveable media file. */
export function isMediaOutputExtension(extension: string): boolean {
  return MEDIA_EXTENSIONS.has(extension.toLowerCase());
}
