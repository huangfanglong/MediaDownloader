import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseH264SpsDimensions, probeMpegTsVideoSize } from "../src/manifests/ts-probe.js";

describe("probeMpegTsVideoSize", () => {
  it("reads the resolution from an H.264 SPS in MPEG-TS", () => {
    const bytes = new Uint8Array(readFileSync("test/fixtures/h264-720p.ts.bin"));
    expect(probeMpegTsVideoSize(bytes)).toEqual({ width: 1280, height: 720 });
  });

  it("rejects a crafted SPS with an oversized pic-order cycle without looping", () => {
    const ue = (value: number): string => {
      const binary = (value + 1).toString(2);
      return "0".repeat(binary.length - 1) + binary;
    };
    const bits =
      ue(0) + ue(0) + ue(1) + "0" + ue(0) + ue(0) + "0".repeat(30) + "1" + "0".repeat(30);
    const padded = bits + "0".repeat((8 - (bits.length % 8)) % 8);
    const payload = Array.from({ length: padded.length / 8 }, (_, index) =>
      parseInt(padded.slice(index * 8, index * 8 + 8), 2),
    );
    const started = performance.now();
    expect(parseH264SpsDimensions(Uint8Array.from([66, 0, 30, ...payload]))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);
  });
});
