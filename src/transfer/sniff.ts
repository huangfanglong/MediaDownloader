/**
 * Best-effort container sniffing for the bytes a transfer actually produced.
 *
 * CDNs frequently serve video with a misleading `text/plain`/`.txt` name or no extension at all.
 * The download must not be saved as `.txt`; sniff the common containers from their magic bytes and
 * use that extension when the plan's extension is missing or non-media.
 */

/** Media output extensions this rebuild can safely name (shared with the saver and validator). */
import { isMediaOutputExtension } from "./media-extensions.js";

export { MEDIA_EXTENSIONS, isMediaOutputExtension } from "./media-extensions.js";

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let value = "";
  for (let index = start; index < start + length && index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    if (byte < 0x20 || byte > 0x7e) return "";
    value += String.fromCharCode(byte);
  }
  return value;
}

function hasMp4Box(bytes: Uint8Array, offset: number): boolean {
  if (bytes.length < offset + 8) return false;
  const box = ascii(bytes, offset + 4, 4);
  return box === "ftyp" || box === "moov" || box === "mdat" || box === "free" || box === "skip";
}

/** ISO base media files share one structure; the major brand says which kind of file it is. */
function isoMediaExtension(bytes: Uint8Array): string {
  const brand = ascii(bytes, 4, 4) === "ftyp" ? ascii(bytes, 8, 4) : "";
  if (brand === "M4A " || brand === "M4B ") return "m4a";
  if (brand === "qt  ") return "mov";
  if (/^3g[a-z0-9]/u.test(brand)) return "3gp";
  return "mp4";
}

/**
 * Names that describe the same container. The sniffer only knows the container, so a more specific
 * planned name from the same group (`.ogv`, `.m4v`, `.mpg`) is kept instead of being replaced.
 */
const SAME_CONTAINER: readonly ReadonlySet<string>[] = [
  new Set(["mp4", "m4v", "f4v"]),
  new Set(["m4a", "mp4"]),
  new Set(["3gp", "3g2"]),
  new Set(["ogg", "oga", "ogv", "ogm", "opus"]),
  new Set(["mkv", "mka"]),
  new Set(["ts", "m2ts", "mts", "m2t"]),
];

const sameContainer = (left: string, right: string): boolean =>
  left === right || SAME_CONTAINER.some((group) => group.has(left) && group.has(right));

/** Sniff one of the containers the browser/worker can produce. */
export function sniffMediaExtension(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return undefined;

  // ISO BMFF / fragmented MP4.
  if (hasMp4Box(bytes, 0)) return isoMediaExtension(bytes);

  // Ebml (WebM and Matroska share the magic; DocType distinguishes them).
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const head = new TextDecoder().decode(bytes.slice(0, 128));
    return /matroska/iu.test(head) ? "mkv" : "webm";
  }

  // MPEG transport stream: 0x47 sync at 188-byte packet boundaries.
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return "ts";

  // FLV / Ogg / WAV / MP3.
  if (ascii(bytes, 0, 3) === "FLV") return "flv";
  if (ascii(bytes, 0, 4) === "OggS") return "ogg";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") return "wav";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "AVI ") return "avi";
  if (ascii(bytes, 0, 4) === "fLaC") return "flac";
  if (ascii(bytes, 0, 3) === "ID3") {
    // An ID3 tag can precede any audio stream; what follows it decides. Its size is stored as four
    // 7-bit bytes after the 6-byte header start.
    const size = [6, 7, 8, 9].reduce((sum, index) => (sum << 7) | ((bytes[index] ?? 0) & 0x7f), 0);
    const after = sniffMediaExtension(bytes.subarray(10 + size));
    return after === "aac" || after === "flac" ? after : "mp3";
  }
  // ADTS (raw AAC) uses the MPEG audio sync word with layer bits 00, which MP3 never has.
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) return "aac";
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return "mp3";

  return undefined;
}

/** Replace a missing/non-media extension with the sniffed container (falling back to mp4). */
export function normalizeMediaOutputExtension(
  extension: string,
  bytes: Uint8Array,
  preferSniffed = false,
): string {
  const normalized = extension.toLowerCase();
  if (!preferSniffed && isMediaOutputExtension(normalized)) return normalized;
  const sniffed = sniffMediaExtension(bytes);
  if (sniffed !== undefined && isMediaOutputExtension(sniffed)) {
    return isMediaOutputExtension(normalized) && sameContainer(normalized, sniffed) ? normalized : sniffed;
  }
  return isMediaOutputExtension(normalized) ? normalized : "mp4";
}
