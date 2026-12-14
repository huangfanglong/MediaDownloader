import { describe, expect, it } from "vitest";
import {
  applyRemoteRuleset,
  createDefaultSettings,
  parseRemoteRuleset,
} from "../src/settings/local.js";
import { behaviourHash, domainHash, isFlagEnabled } from "../src/settings/flags.js";

describe("remote ruleset parsing", () => {
  it("merges remote behaviours, notifications, and experiments over defaults", () => {
    const host = "example.test";
    const update = parseRemoteRuleset({
      schema_version: 4,
      rules_revision: "10.6.1.3",
      behaviours: {
        websites: [
          {
            behaviour_hash: behaviourHash("STRIP_GET_PARAM_WEBSITES"),
            domain_hash_set: [domainHash(host)],
          },
        ],
      },
      experiments: { experiment_hash_test: true },
      remote_notifications: [
        {
          title: "Notice",
          description: "Details",
          level: "HAPPY",
          link_to: "https://example.test/more",
        },
      ],
    });
    expect(update).toBeDefined();
    const state = applyRemoteRuleset(createDefaultSettings(), update!, 1234);
    expect(isFlagEnabled(state.remote_behaviours, "STRIP_GET_PARAM_WEBSITES", host)).toBe(true);
    expect(state.experiments.experiment_hash_test).toBe(true);
    expect(state.remote_ruleset_revision).toBe("10.6.1.3");
    expect(state.ruleset_last_refresh_ms).toBe(1234);
    expect(state.remote_notifications.get("remote_0")?.title).toBe("Notice");
  });

  it("rejects malformed or incompatible rulesets", () => {
    expect(parseRemoteRuleset(null)).toBeUndefined();
    expect(parseRemoteRuleset({ schema_version: 99 })).toBeUndefined();
  });
});
