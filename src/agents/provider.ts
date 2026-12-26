import type { RepoAgent } from "./guidance.js";
import type { Mode } from "./client.js";

/** Translate existing Slackode names, including per-job provider/model overrides. */
const providers: Record<string, string> = {
  "amazon-bedrock": "bedrock",
  "google-vertex-ai": "google-cloud",
};

export function harnessModel(mode: Mode, profile?: RepoAgent) {
  const env = process.env;
  const job = mode === "job";
  // Pin inference independently of the repository's instructions, permissions
  // and step budget. Do not send one model's sampling options to another.
  const models = env.HARNESS_PROFILE_MODELS?.trim();
  const settings = job || models === "inherit" ? undefined : profile;
  let provider = env.PROVIDER ?? "github-copilot";
  let model = env.MODEL ?? "claude-sonnet-4.6";
  const override = job ? env.JOBS_MODEL : settings?.model;
  if (override) {
    const split = override.indexOf("/");
    const target = split === -1 ? provider : override.slice(0, split);
    // A repository may choose a model, but cannot redirect prompts to another
    // provider without the operator explicitly configuring that destination.
    if (!job && provider !== target && !models?.split(",").some(m => m.trim() === override)) {
      throw new Error("The profile model uses an unapproved provider. An operator can set HARNESS_PROFILE_MODELS=inherit to use the bot's configured model.");
    }
    provider = target;
    model = override.slice(split + 1);
  }
  const endpoint = env.HARNESS_OPENAI_BASE_URL;
  if (endpoint && provider !== "openai") throw new Error("HARNESS_OPENAI_BASE_URL requires PROVIDER=openai");
  const opus = provider === "amazon-bedrock" && /^(?:(?:us|global)\.)?anthropic\.claude-opus-5-[56]$/.test(model);
  const variant = job ? env.JOBS_VARIANT : settings?.variant ?? (mode === "qa" && opus ? env.HARNESS_OPUS_QA_EFFORT : undefined);
  if (opus && variant !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(variant)) {
    throw new Error("Unsupported Opus effort");
  }
  const cachePolicy = opus && mode === "qa"
    ? env.HARNESS_BEDROCK_CACHE === "0" ? "off" : env.HARNESS_OPUS_QA_CACHE ?? "5m"
    : undefined;
  if (cachePolicy !== undefined && !["off", "5m", "mixed", "1h"].includes(cachePolicy)) {
    throw new Error("Unsupported Opus Q&A cache policy");
  }
  return {
    modelKey: provider + "/" + model,
    model: endpoint ? model : `${providers[provider] ?? provider}:${model}`,
    variant, endpoint, cachePolicy,
    temperature: settings?.temperature, topP: settings?.topP,
  };
}

/** No Slack, Linear, Git or registry secrets in the inference worker. */
export function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYDANTIC_AI_NO_BANNER: "1", PYDANTIC_AI_NO_VERSION_CHECK: "1",
    GITHUB_COPILOT_API_KEY: process.env.COPILOT_TOKEN ?? process.env.GITHUB_COPILOT_API_KEY,
  };
  for (const key of [
    "PATH", "HOME", "TMPDIR", "LANG", "SSL_CERT_FILE", "AWS_REGION", "AWS_DEFAULT_REGION", "HARNESS_BEDROCK_CACHE",
    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE",
    "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "AWS_BEARER_TOKEN_BEDROCK", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_LOCATION", "GOOGLE_API_KEY",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.AWS_DEFAULT_REGION ??= env.AWS_REGION;
  return env;
}

/** The pinned OpenCode catalog predates Opus 5.5 and 5.6. Keep operator overrides intact. */
export function opusModels(id: string) {
  if (!/^(us|global)\.anthropic\.claude-opus-5-[56]$/.test(id)) return {};
  const us = id.startsWith("us.");
  return {
    [id]: {
      id, name: `Claude Opus 5.${id.at(-1)}`, family: "claude-opus",
      attachment: true, reasoning: true, temperature: false, tool_call: true,
      modalities: { input: ["text", "image", "pdf"], output: ["text"] },
      limit: { context: 1_000_000, output: 128_000 },
      // USD per million tokens, five-minute writes. The US profile includes the geographic premium.
      cost: us ? { input: 4.4, output: 22, cache_read: 0.22, cache_write: 5.5 } :
        { input: 4, output: 20, cache_read: 0.20, cache_write: 5 },
    },
  };
}
