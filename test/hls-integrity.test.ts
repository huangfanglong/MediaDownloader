/**
 * What an HLS download contains, and what the user is told about it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchBytesInPage } from "../src/extension/content-script.js";
import { Channel } from "../src/protocol/channels.js";
import { RELAY_MESSAGES } from "../src/protocol/rebuild-messages.js";
import { reportFinished } from "../src/extension/download-report.js";
import { applyOutputFormat } from "../src/plan/output-format.js";
import { bytesForRange } from "../src/transfer/range-integrity.js";
import type { FetchLike } from "../src/transfer/fetch.js";
import { fakeFfmpeg, makeWorker, planFor, reply } from "./helpers/worker-harness.js";

beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:hls");
  vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const media = (lines: string[], end = true): string =>
  ["#EXTM3U", ...lines, ...(end ? ["#EXT-X-ENDLIST"] : [])].join("\n");
const segments = (count: number, seconds = 6, prefix = "s"): string[] =>
  Array.from({ length: count }, (_, index) => `#EXTINF:${seconds},\n${prefix}${index}.ts`);

describe("a master playlist that planning could not resolve", () => {
  const master = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",URI="audio-de.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio-en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160,CODECS="avc1.640033,mp4a.40.2",AUDIO="a"',
    "v2160.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"',
    "v720.m3u8",
  ].join("\n");
  const host = "https://cdn.test/show/";
  const serve = (asked: string[]): FetchLike => async (url) => {
    const name = url.slice(host.length);
    asked.push(name);
    if (name === "master.m3u8") return reply(200, master);
    if (name.endsWith(".m3u8")) return reply(200, media(segments(1, 6, name.replace(".m3u8", "-"))));
    return reply(200, new Uint8Array(1500));
  };

  it("downloads the audio track that belongs to the video", async () => {
    const asked: string[] = [];
    const ffmpeg = fakeFfmpeg();
    const { worker } = makeWorker(serve(asked), { ffmpeg });
    const outcome = await worker.runPlan(planFor(`${host}master.m3u8`));
    expect(outcome).toMatchObject({ tag: "Ok", value: { output_extension: "mp4" } });
    expect(asked).toEqual(["master.m3u8", "v2160.m3u8", "v2160-0.ts", "audio-en.m3u8", "audio-en-0.ts"]);
    expect(ffmpeg.jobs[0]?.inputs).toHaveLength(2);
  });

  it("follows the wanted quality and audio language", async () => {
    const asked: string[] = [];
    const { worker } = makeWorker(serve(asked), { ffmpeg: fakeFfmpeg() });
    await worker.runPlan(
      planFor(`${host}master.m3u8`, {
        preferred_height: 1080, // not offered: the closest lower one wins, never 4K
        audio_preference: { strategy: "user_language", languages: ["de"] },
      }),
    );
    expect(asked.filter((name) => name.endsWith(".m3u8"))).toEqual(["master.m3u8", "v720.m3u8", "audio-de.m3u8"]);
  });

  it("takes only the audio track for an audio download", async () => {
    const asked: string[] = [];
    const { worker } = makeWorker(serve(asked), { ffmpeg: fakeFfmpeg() });
    await worker.runPlan(planFor(`${host}master.m3u8`, { strategy: "m3u8_audio_only", extension: "mp3", muxer: "mp3" }));
    expect(asked).toEqual(["master.m3u8", "audio-en.m3u8", "audio-en-0.ts"]);
  });
});

describe("byte-range segments", () => {
  const file = new Uint8Array(8000).map((_, index) => index % 251);
  const playlist = media([0, 1, 2, 3].flatMap((part) => ["#EXTINF:2,", `#EXT-X-BYTERANGE:2000@${part * 2000}`, "all.ts"]));
  const cut = (range: string | null): Uint8Array => {
    const [, start, end] = /bytes=(\d+)-(\d+)/u.exec(range ?? "") ?? [];
    return start === undefined ? file : file.slice(Number(start), Number(end) + 1);
  };

  it("writes the file once when the server ignores Range", async () => {
    const { worker, written } = makeWorker(async (url) => (url.endsWith(".m3u8") ? reply(200, playlist) : reply(200, file)));
    expect((await worker.runPlan(planFor("https://cdn.test/v.m3u8"))).tag).toBe("Ok");
    expect(written()["d1.m2ts"]).toEqual(file);
  });

  it("passes the range on when the page has to fetch the segment", async () => {
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      return new Response(cut(range) as BodyInit, { status: range === null ? 200 : 206 });
    });
    const { worker, hub, written } = makeWorker(async (url) => (url.endsWith(".m3u8") ? reply(200, playlist) : reply(403)));
    worker.start();
    const service = hub.endpoint("service");
    service.addEventListener("message", ({ data }) => {
      const { msg } = data as { msg: { name: string; data: { request_id: string; url: string; range?: string } } };
      if (msg.name !== RELAY_MESSAGES.WorkerFetchBytesRequest) return;
      void fetchBytesInPage(msg.data.url, msg.data.range).then((result) =>
        service.postMessage({
          channel: Channel.FromServiceToWorker,
          msg: { name: RELAY_MESSAGES.WorkerFetchBytesResult, data: { request_id: msg.data.request_id, ...result } },
        }),
      );
    });
    expect((await worker.runPlan(planFor("https://cdn.test/v.m3u8"))).tag).toBe("Ok");
    expect(written()["d1.m2ts"]).toEqual(file);
  });

  it("accepts a page reply whose Content-Range is hidden, but no other part of the file", () => {
    const body = file.slice(2000, 4000);
    expect(bytesForRange("bytes=2000-3999", { status: 206, body })).toEqual({ tag: "Ok", value: body });
    expect(bytesForRange("bytes=2000-3999", { status: 206, body, contentRange: "bytes 0-1999/8000" }).tag).toBe("Err");
    expect(bytesForRange("bytes=2000-3999", { status: 206, body: file }).tag).toBe("Err");
    expect(bytesForRange("bytes=9000-9999", { status: 200, body: file }).tag).toBe("Err");
  });
});

describe("files that are not the whole media", () => {
  const run = (text: string, missing: RegExp | undefined = undefined) =>
    makeWorker(async (url) => {
      if (url.endsWith(".m3u8")) return reply(200, text);
      return missing?.test(url) ? reply(404) : reply(200, new Uint8Array(500));
    }).worker.runPlan(planFor("https://cdn.test/v.m3u8"));

  it("reports the segments that were left out", async () => {
    expect(await run(media(segments(100)), /\/s4[0-4]\.ts/u)).toMatchObject({
      tag: "Ok",
      value: { incomplete: [{ kind: "missing_segments", missing: 5, total: 100, seconds: 30 }] },
    });
    const whole = await run(media(segments(100)));
    expect(whole.tag === "Ok" && whole.value.incomplete).toBeUndefined();
  });

  it("does not skip a later initialization section", async () => {
    const text = media(['#EXT-X-MAP:URI="a.mp4"', ...segments(30, 6, "a"), '#EXT-X-MAP:URI="b.mp4"', ...segments(30, 6, "b")]);
    expect((await run(text, /b\.mp4/u)).tag).toBe("Err");
  });

  it("recognises a live window, and does not call a finished video live for lacking an end marker", async () => {
    const live = await run(media(["#EXT-X-MEDIA-SEQUENCE:812", ...segments(5)], false));
    expect(live).toMatchObject({ tag: "Ok", value: { incomplete: [{ kind: "live_window", seconds: 30 }] } });
    const unmarked = await run(media(segments(50), false));
    expect(unmarked.tag === "Ok" && unmarked.value.incomplete).toBeUndefined();
  });

  it("tells about the subtitles of a transport stream that MP4 cannot hold, next to other gaps", async () => {
    const finish = async (subtitles: boolean, missing?: RegExp) => {
      const { worker } = makeWorker(
        async (url) => {
          if (url.endsWith(".m3u8")) return reply(200, media(segments(100)));
          return missing?.test(url) ? reply(404) : reply(200, new Uint8Array(500));
        },
        { ffmpeg: fakeFfmpeg({ extras: { subtitles } }) },
      );
      const outcome = await worker.runPlan(applyOutputFormat(planFor("https://cdn.test/v.m3u8"), "mp4"));
      if (outcome.tag === "Err") throw new Error(outcome.error);
      expect(outcome.value.output_extension).toBe("mp4");
      return outcome.value;
    };
    expect((await finish(false)).incomplete).toBeUndefined();
    expect((await finish(true)).incomplete).toEqual([{ kind: "dropped_streams", streams: ["subtitles"] }]);
    const both = await finish(true, /\/s4[01]\.ts/u);
    expect(reportFinished(planFor("https://cdn.test/v.m3u8"), both).notification).toEqual({
      type: "download_incomplete",
      message: "clip.mp4: 2 of 100 parts could not be downloaded, about 0:12; its subtitles do not fit into this format",
    });
  });

  it("tells about subtitles that a merge with a separate audio track leaves behind", async () => {
    const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="A",DEFAULT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nvideo.m3u8';
    const { worker } = makeWorker(
      async (url) => {
        if (url.endsWith("master.m3u8")) return reply(200, master);
        return url.endsWith(".m3u8") ? reply(200, media(segments(2))) : reply(200, new Uint8Array(900));
      },
      { ffmpeg: fakeFfmpeg({ extras: { subtitles: true } }) },
    );
    expect(await worker.runPlan(planFor("https://cdn.test/master.m3u8"))).toMatchObject({
      value: { output_extension: "mp4", incomplete: [{ kind: "dropped_streams", streams: ["subtitles"] }] },
    });
  });
});
