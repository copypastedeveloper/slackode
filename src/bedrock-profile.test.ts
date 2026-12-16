import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { applyBedrockInferenceProfile } from "./bedrock-profile.js";

const ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123xyz";
const MODEL = "us.anthropic.claude-opus-5-5";

function run(provider: string, model: string, arn: string | undefined) {
  const config: Record<string, any> = { model: `${provider}/${model}` };
  const warnings: string[] = [];
  const applied = applyBedrockInferenceProfile(config, provider, model, arn, (m) => warnings.push(m));
  return { config, warnings, applied };
}

describe("applyBedrockInferenceProfile", () => {
  it("adds an entry keyed by the catalog ID that sends the ARN", () => {
    const { config, applied, warnings } = run("amazon-bedrock", MODEL, ARN);
    assert.equal(applied, true);
    assert.deepEqual(warnings, []);
    assert.equal(config.model, `amazon-bedrock/${MODEL}`);
    const entry = config.provider["amazon-bedrock"].models[MODEL];
    assert.equal(entry.id, ARN);
    assert.deepEqual(entry.limit, { context: 1_000_000, output: 128_000 });
    assert.equal(entry.reasoning, true);
    assert.equal(entry.temperature, false);
    assert.equal("efforts" in entry, false);
  });

  it("gives Claude adaptive reasoning variants for every effort", () => {
    const { config } = run("amazon-bedrock", MODEL, ARN);
    const variants = config.provider["amazon-bedrock"].models[MODEL].variants;
    assert.deepEqual(Object.keys(variants), ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(variants.high, {
      reasoningConfig: { type: "adaptive", maxReasoningEffort: "high", display: "summarized" },
    });
  });

  it("keeps other provider settings already in the config", () => {
    const config: Record<string, any> = {
      provider: { "amazon-bedrock": { options: { region: "us-east-1" }, models: { other: { id: "x" } } } },
    };
    applyBedrockInferenceProfile(config, "amazon-bedrock", MODEL, ARN, () => {});
    assert.deepEqual(config.provider["amazon-bedrock"].options, { region: "us-east-1" });
    assert.deepEqual(config.provider["amazon-bedrock"].models.other, { id: "x" });
  });

  it("does nothing when the ARN is unset", () => {
    const { config, applied, warnings } = run("amazon-bedrock", MODEL, undefined);
    assert.equal(applied, false);
    assert.deepEqual(warnings, []);
    assert.equal(config.provider, undefined);
  });

  for (const [label, provider, model, arn] of [
    ["another provider", "github-copilot", MODEL, ARN],
    ["a system profile ID instead of an ARN", "amazon-bedrock", MODEL, "us.anthropic.claude-opus-5-5"],
    ["a system inference-profile ARN", "amazon-bedrock", MODEL, "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5"],
    ["a model without settings", "amazon-bedrock", "us.anthropic.claude-haiku-5-5", ARN],
  ] as const) {
    it(`warns and leaves the config alone for ${label}`, () => {
      const { config, applied, warnings } = run(provider, model, arn);
      assert.equal(applied, false);
      assert.equal(warnings.length, 1);
      assert.equal(config.provider, undefined);
    });
  }
});
