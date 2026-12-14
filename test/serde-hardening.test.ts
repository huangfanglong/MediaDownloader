import { describe, expect, it } from "vitest";
import { decode } from "../src/protocol/serde.js";

describe("serde decode hardening", () => {
  it("rejects untagged primitives and non-primitive primitive payloads", () => {
    expect(() => decode("plain")).toThrow("not tagged");
    expect(() => decode({ __serde_tag: "primitive", __serde_val: { __proto__: null, x: 1 } })).toThrow(
      "primitive payload",
    );
    expect(() => decode({ __serde_tag: "primitive", __serde_val: [1] })).toThrow("primitive payload");
  });

  it("rejects malformed collection payloads with protocol errors", () => {
    expect(() => decode({ __serde_tag: "array", __serde_val: 5 })).toThrow("array payload");
    expect(() => decode({ __serde_tag: "set", __serde_val: null })).toThrow("set payload");
    expect(() => decode({ __serde_tag: "map", __serde_val: [[1]] })).toThrow("malformed map entry");
    expect(() => decode({ __serde_tag: "map", __serde_val: [[{}, {}]] })).toThrow("not tagged");
  });
});
