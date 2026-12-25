/**
 * Transfer/assembly layer.
 *
 * Module map (rebuild):
 *  - `queue.ts`   — global download concurrency gate.
 *  - `retry.ts`   — attempt/backoff/timeout policy and the proven constants.
 *  - `fetch.ts`   — one HTTP attempt, header sets and DNR session-rule model.
 *  - `stall-watch.ts` — gives up requests that the server leaves hanging, so they can be repeated.
 *  - `outage.ts`  — how long and how often to ask again while there is no connection.
 *  - `resume.ts`  — one file over several connections, each going on where the last one stopped.
 *  - `host-pace.ts` — how fast a server may be asked, learned from its refusals.
 *  - `limits.ts`  — in-memory body ceilings for what the worker will buffer (segments, tracks).
 *  - `assemble.ts`— HLS segment descriptors, init/AES boundary, concatenation, progress gates.
 *  - `remux.ts`   — staged-output MIME type.
 *  - `save.ts`    — filename, `chrome.downloads` request, terminal-state and error mapping.
 *
 * The layer is intentionally free of messaging and browser APIs: HTTP is an injected `FetchLike`,
 * decryption is an injected `Aes128Decrypter`, and saving is a plain data structure handed to the
 * extension shell.
 */
export * from "./queue.js";
export * from "./retry.js";
export * from "./fetch.js";
export * from "./limits.js";
export * from "./assemble.js";
export * from "./remux.js";
export * from "./save.js";
