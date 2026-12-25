import { handleMediaStreamRequest, itemFromHint } from "../../src/extension/content-script.js";
import { DownloadWorker } from "../../src/extension/download-worker.js";
import type { Envelope } from "../../src/extension/gateways.js";
import type { PageMediaHint } from "../../src/extension/media-hint.js";
import { MediaDownloaderService } from "../../src/extension/service-worker.js";
import { Channel } from "../../src/protocol/channels.js";
import { MSG, type DoDownloadPayload } from "../../src/protocol/messages.js";
import { RELAY_MESSAGES } from "../../src/protocol/rebuild-messages.js";
import { encode } from "../../src/protocol/serde.js";
import type { FetchLike } from "../../src/transfer/fetch.js";
import { FakeChannelHub, createFakeGateway, flush, sniffDetails } from "./service-harness.js";
import { createFakeOpfs } from "./transfer-fakes.js";
import { fakeFfmpeg } from "./worker-harness.js";

export const TAB = 7;
export const PAGE = "https://site.test/watch";

/**
 * The service and its download worker, connected the way the browser connects them: the service makes
 * its own client, so every question of the worker takes its real way. `fetchImpl` is all servers.
 */
export async function connectApp(fetchImpl: FetchLike, ffmpeg = fakeFfmpeg()) {
  const gateway = createFakeGateway(PAGE, new Map());
  const hub = new FakeChannelHub();
  const opfs = createFakeOpfs();
  gateway.workerBus.openWorkerChannel = () => hub.endpoint("service");
  const worker = new DownloadWorker({
    channel: hub.endpoint("worker"),
    fetchImpl,
    openRoot: async () => opfs.root,
    ffmpeg,
  });
  worker.start();
  const startService = async (): Promise<MediaDownloaderService> => {
    const started = new MediaDownloaderService({ gateway, fetchImpl, opfsRoot: async () => opfs.root });
    await started.start();
    return started;
  };
  let service = await startService();
  let requestId = 0;

  const fromPage = (name: string, data: unknown, url = PAGE): Promise<void> =>
    gateway.deliverToService({ msg: { name, data }, channel: Channel.FromInjectedToService } as Envelope, {
      tab: { id: TAB },
      frameId: 0,
      url,
    });
  return {
    gateway,
    /** Have the page fetch what it is asked to. Its servers are the global `fetch`. */
    fetchInPage() {
      const runtime = {
        sendMessage: async ({ msg }: Envelope) => {
          await fromPage(msg.name ?? "", msg.data);
          return gateway.lastServiceResponse();
        },
      };
      gateway.runtime.sendToTab = async (_tabId, { msg }) => {
        if (msg.name !== RELAY_MESSAGES.MediaStreamRequest) return;
        await handleMediaStreamRequest(runtime as never, msg.data as { request_id: string; url: string });
      };
    },
    /** Files that are still in the extension's own storage. */
    leftovers: () => [...opfs.files.keys()],
    /** The page requests something, and the service sees the request and its answer. */
    async request(url: string, { headers = {}, type = "application/vnd.apple.mpegurl" }: { headers?: Record<string, string>; type?: string } = {}) {
      requestId += 1;
      const seen = { requestId: `r${requestId}`, initiator: new URL(PAGE).origin, timeStamp: Date.now() };
      const requestHeaders = Object.entries({ "User-Agent": "Test", ...headers }).map(([name, value]) => ({ name, value }));
      gateway.triggerSendHeaders({ ...sniffDetails(url, type), ...seen, requestHeaders });
      await gateway.triggerResponseStarted({ ...sniffDetails(url, type), ...seen });
      for (let turn = 0; turn < 10; turn += 1) await flush();
    },
    /** The page's own scripts find something. */
    async hint(hint: Pick<PageMediaHint, "url" | "kind"> & Partial<PageMediaHint>, page = PAGE) {
      await fromPage(MSG.injectedToService.OnMedia, {
        media: encode(itemFromHint({ source: "resource-entry", referer: page, ...hint }, page)),
      });
      for (let turn = 0; turn < 10; turn += 1) await flush();
    },
    fromPage,
    media: () => [...service.getEngine().mediaForTab(TAB).values()],
    session: () => service.getSession(),
    /** Click Download in the first row, and wait for the end. */
    async download(choices: Pick<DoDownloadPayload, "output_format"> = {}) {
      const [first] = service.getEngine().mediaForTab(TAB).values();
      const before = service.getSession().notifications.size;
      await gateway.deliverToService({
        msg: { name: MSG.contentToService.DoDownload, data: { tab_id: TAB, media_hash: first?.hash, ...choices } },
        channel: Channel.FromContentToService,
      } as Envelope);
      for (let turn = 0; turn < 2_000 && service.getSession().notifications.size === before; turn += 1) await flush();
      return [...service.getSession().notifications.values()].at(-1);
    },
    /** The browser stops the service worker, which runs no code of its own then, and starts it again. */
    async restart() {
      for (const dispose of (service as unknown as { disposers: Array<() => void> }).disposers.splice(0)) dispose();
      service = await startService();
    },
  };
}
