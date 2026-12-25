/** The two scripts of a page talk to each other, and to nobody else. */
import { describe, expect, it, vi } from "vitest";
import { joinPageBridge, offerPageBridge, type PageBridge } from "../src/extension/page-bridge.js";

const arrival = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** What arrives at one end. */
const listenTo = (bridge: PageBridge): unknown[] => {
  const received: unknown[] = [];
  bridge.addEventListener("message", ({ data }) => received.push(data));
  return received;
};

describe("the bridge between the scripts of a page", () => {
  it.each(["content script", "page hook"])("joins them when the %s starts first", async (first) => {
    const document = new EventTarget();
    const early = first === "page hook" ? joinPageBridge(document) : offerPageBridge(document);
    const late = first === "page hook" ? offerPageBridge(document) : joinPageBridge(document);
    const [atEarly, atLate] = [listenTo(early), listenTo(late)];
    early.postMessage({ msg: { name: "hints", data: [1, undefined] }, channel: 4 });
    late.postMessage("answer");
    await arrival();
    expect(atLate).toEqual([{ msg: { name: "hints", data: [1, undefined] }, channel: 4 }]);
    expect(atEarly).toEqual(["answer"]);
  });

  it("keeps out a document with the same address, and whoever comes to this one later", async () => {
    const [document, twin] = [new EventTarget(), new EventTarget()];
    const page = vi.fn();
    const [script, hook] = [offerPageBridge(document), joinPageBridge(document)];
    const [otherScript, otherHook] = [offerPageBridge(twin), joinPageBridge(twin)];
    for (const type of ["message", "media-downloader-offer", "media-downloader-ready"]) document.addEventListener(type, page);
    const own = listenTo(hook);
    const others = [listenTo(otherScript), listenTo(otherHook)];
    script.postMessage("for the page hook");
    await arrival();
    expect([own, ...others]).toEqual([["for the page hook"], [], []]);
    expect(page).not.toHaveBeenCalled();
  });

  it("goes on with the content script of an updated extension", async () => {
    const document = new EventTarget();
    const old = offerPageBridge(document);
    const hook = joinPageBridge(document);
    const atOld = listenTo(old);
    const atNew = listenTo(offerPageBridge(document));
    hook.postMessage("hints");
    await arrival();
    expect([atOld, atNew]).toEqual([[], ["hints"]]);
  });

  it("ends for a listener that is removed", async () => {
    const document = new EventTarget();
    const [script, hook] = [offerPageBridge(document), joinPageBridge(document)];
    const listener = vi.fn();
    script.addEventListener("message", listener);
    script.removeEventListener("message", listener);
    hook.postMessage("late");
    await arrival();
    expect(listener).not.toHaveBeenCalled();
  });
});
