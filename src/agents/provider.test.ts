import assert from "node:assert/strict";
import test from "node:test";
import { harnessModel, opusModels, workerEnv } from "./provider.js";
import type { RepoAgent } from "./guidance.js";

test("provider configuration limits credentials and cross-provider overrides", () => {
  const original = process.env;
  try {
    process.env = {
      PATH: original.PATH, COPILOT_TOKEN: "fixture", GITHUB_TOKEN: "git-only", SLACK_BOT_TOKEN: "bot-only",
      AWS_REGION: "us-east-1",
    };
    const env = workerEnv();
    assert.equal(env.GITHUB_COPILOT_API_KEY, "fixture");
    assert.equal(env.AWS_DEFAULT_REGION, "us-east-1");
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.SLACK_BOT_TOKEN, undefined);
    assert.equal(harnessModel("qa").model, "github-copilot:claude-sonnet-4.6");
    process.env.PROVIDER = "google-vertex-ai";
    process.env.MODEL = "gemini-2.5-flash";
    assert.equal(harnessModel("qa").model, "google-cloud:gemini-2.5-flash");
    const profile: RepoAgent = { name: "review", instructions: "", rules: {}, allows: () => true,
      model: "openrouter/anthropic/claude-sonnet-4", variant: "low" };
    assert.throws(() => harnessModel("qa", profile), /unapproved provider/);
    process.env.HARNESS_PROFILE_MODELS = "openrouter/anthropic/claude-sonnet-4";
    assert.equal(harnessModel("qa", profile).model, "openrouter:anthropic/claude-sonnet-4");
    assert.throws(() => harnessModel("qa", { ...profile, model: profile.model + "-other" }), /unapproved/);
    process.env.JOBS_MODEL = "amazon-bedrock/us.anthropic.claude-sonnet-4-6";
    assert.equal(harnessModel("job").model, "bedrock:us.anthropic.claude-sonnet-4-6");
  } finally {
    process.env = original;
  }
});

test("inherit pins repository agents to the operator's model and keeps the job configuration separate", () => {
  const original = process.env;
  try {
    process.env = {
      PROVIDER: "amazon-bedrock", MODEL: "us.anthropic.claude-opus-5-5", HARNESS_OPUS_QA_EFFORT: "medium",
      HARNESS_PROFILE_MODELS: "inherit", JOBS_MODEL: "job-model", JOBS_VARIANT: "low",
    };
    for (const model of ["github-copilot/gpt-5.4", "amazon-bedrock/other", "other"]) {
      const profile: RepoAgent = { name: "review", instructions: "Review only", rules: {}, allows: () => false,
        model, variant: "high", temperature: 0.3, topP: 0.75 };
      for (const mode of ["qa", "planning", "code"] as const) {
        assert.deepEqual(harnessModel(mode, profile), harnessModel(mode));
      }
      assert.equal(harnessModel("job", profile).model, "bedrock:job-model");
      assert.equal(harnessModel("job", profile).variant, "low");
    }
  } finally {
    process.env = original;
  }
});

test("Bedrock Opus effort can be tuned independently for Q&A without changing jobs or other models", () => {
  const original = process.env;
  try {
    for (const MODEL of ["us.anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5-6"]) {
      process.env = { PROVIDER: "amazon-bedrock", MODEL, JOBS_VARIANT: "high" };
      assert.equal(harnessModel("qa").variant, undefined);
      process.env.HARNESS_OPUS_QA_EFFORT = "low";
      assert.equal(harnessModel("qa").variant, "low");
      for (const mode of ["planning", "code", "enrich", "context", "shorten", "description"] as const) {
        assert.equal(harnessModel(mode).variant, undefined);
      }
      const profile: RepoAgent = { name: "support", instructions: "", rules: {}, allows: () => true, variant: "xhigh" };
      assert.equal(harnessModel("qa", profile).variant, "xhigh");
      assert.equal(harnessModel("job").variant, "high");
      assert.equal(opusModels(MODEL)[MODEL]?.cost.cache_read, 0.22);
      process.env.HARNESS_OPUS_QA_EFFORT = "disabled";
      assert.throws(() => harnessModel("qa"), /Unsupported Opus/);
      process.env.MODEL = "us.anthropic.claude-sonnet-4-6";
      assert.equal(harnessModel("qa").variant, undefined);
      assert.deepEqual(opusModels(process.env.MODEL), {});
    }
  } finally {
    process.env = original;
  }
});

test("only Opus Q&A can request an extended cache and the global opt-out always wins", () => {
  const original = process.env;
  try {
    process.env = { PROVIDER: "amazon-bedrock", MODEL: "us.anthropic.claude-opus-5-5" };
    assert.equal(harnessModel("qa").cachePolicy, "5m");
    for (const value of ["5m", "mixed", "1h", "off"]) {
      process.env.HARNESS_OPUS_QA_CACHE = value;
      assert.equal(harnessModel("qa").cachePolicy, value);
      for (const mode of ["planning", "code", "enrich", "context", "shorten", "description", "job"] as const) {
        assert.equal(harnessModel(mode).cachePolicy, undefined);
      }
    }
    process.env.HARNESS_OPUS_QA_CACHE = "unknown";
    assert.throws(() => harnessModel("qa"), /cache policy/);
    process.env.HARNESS_OPUS_QA_CACHE = "1h";
    process.env.HARNESS_BEDROCK_CACHE = "0";
    assert.equal(harnessModel("qa").cachePolicy, "off");
    process.env.PROVIDER = "openai";
    assert.equal(harnessModel("qa").cachePolicy, undefined);
  } finally {
    process.env = original;
  }
});
