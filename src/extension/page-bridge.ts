/**
 * Joins the two scripts of one document: the page hook, which sees the page's own variables, and the
 * content script, which may talk to the extension.
 *
 * They meet at the document, which is all they share, before any script of the page runs. From then on
 * they talk through a port that nobody else has. They used to talk on a `BroadcastChannel` named after
 * the page's address: it reached every tab and frame with the same address, so each of them did the
 * work of all and listed what the others had found.
 *
 * Only the meeting needs the document. A page that writes itself anew (`document.open`) removes every
 * listener there, but not the port.
 */
export interface PageBridge {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: PageBridgeListener): void;
  removeEventListener(type: "message", listener: PageBridgeListener): void;
}

type PageBridgeListener = (event: { data: unknown }) => void;

const READY = "media-downloader-ready";
const OFFER = "media-downloader-offer";

class PortBridge implements PageBridge {
  private port: MessagePort | undefined;
  private readonly listeners = new Set<PageBridgeListener>();

  connect(port: MessagePort): void {
    this.port?.close();
    this.port = port;
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      for (const listener of this.listeners) listener({ data });
    };
  }

  /** Lost as long as the other script is not there. The content script asks again every few seconds. */
  postMessage(message: unknown): void {
    this.port?.postMessage(message);
  }

  addEventListener(_type: "message", listener: PageBridgeListener): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: PageBridgeListener): void {
    this.listeners.delete(listener);
  }
}

/** The content script's end. Whichever script comes first, the other one finds it. */
export function offerPageBridge(document: EventTarget): PageBridge {
  const bridge = new PortBridge();
  const offer = (): void => {
    const { port1, port2 } = new MessageChannel();
    bridge.connect(port1);
    document.dispatchEvent(new MessageEvent(OFFER, { ports: [port2] }));
  };
  document.addEventListener(READY, offer);
  offer();
  return bridge;
}

/** The page hook's end. After an update of the extension it goes on with the new content script. */
export function joinPageBridge(document: EventTarget): PageBridge {
  const bridge = new PortBridge();
  document.addEventListener(OFFER, (event) => {
    const [port] = (event as MessageEvent).ports;
    if (port !== undefined) bridge.connect(port);
  });
  document.dispatchEvent(new Event(READY));
  return bridge;
}
