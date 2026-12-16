/**
 * Route MODEL through an Amazon Bedrock application inference profile.
 *
 * An application inference profile carries cost-allocation tags, so Bedrock
 * spend made through it can be split out in Cost Explorer. OpenCode can't take
 * the profile ARN as MODEL: the ARN isn't in its model catalog, so it is
 * rejected. Instead MODEL keeps the catalog ID and we add a provider model
 * entry, keyed by that ID, whose `id` (the ID sent to Bedrock) is the ARN.
 *
 * Pinned to opencode-ai 1.15.13 behaviour:
 * - An entry with `id` set looks the catalog up by that ID, finds nothing and
 *   inherits nothing, so limits, cost and capabilities are spelled out below
 *   (from the models.dev catalog). A context limit of 0 would turn off
 *   auto-compaction.
 * - Reasoning variants are generated from the wire ID. For an ARN that yields
 *   Nova-style reasoningConfig, which Claude rejects, so the Claude adaptive
 *   variants are given explicitly and deep-merged over the generated ones.
 * - Prompt caching keys off the entry key, which still contains "claude".
 */

const PROFILE_ARN = /^arn:aws[a-z-]*:bedrock:[a-z0-9-]+:\d{12}:application-inference-profile\/[a-z0-9]+$/;

interface ProfileModel {
  name: string;
  tool_call: boolean;
  attachment: boolean;
  reasoning: boolean;
  temperature: boolean;
  modalities: { input: string[]; output: string[] };
  limit: { context: number; output: number };
  cost: { input: number; output: number; cache_read: number; cache_write: number };
  efforts: string[];
}

/** Catalog values per MODEL this supports. Add an entry before pointing another model at a profile. */
const PROFILE_MODELS: Record<string, ProfileModel> = {
  "us.anthropic.claude-opus-5-5": {
    name: "Claude Opus 5.5 (US, application inference profile)",
    tool_call: true,
    attachment: true,
    reasoning: true,
    temperature: false,
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    limit: { context: 1_000_000, output: 128_000 },
    cost: { input: 4.4, output: 22, cache_read: 0.22, cache_write: 5.5 },
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
};

/**
 * Adds the profile model entry to `config` when `arn` is set. Leaves `config`
 * untouched, with a warning, when the provider, ARN or model doesn't fit, so a
 * bad value falls back to calling the model directly instead of failing boot.
 * Returns true when the entry was added.
 */
export function applyBedrockInferenceProfile(
  config: Record<string, any>,
  provider: string,
  model: string,
  arn: string | undefined,
  log: (msg: string) => void = console.warn,
): boolean {
  if (!arn) return false;
  if (provider !== "amazon-bedrock") {
    log(`[config] BEDROCK_INFERENCE_PROFILE_ARN ignored: PROVIDER is ${provider}, not amazon-bedrock.`);
    return false;
  }
  if (!PROFILE_ARN.test(arn)) {
    log(`[config] BEDROCK_INFERENCE_PROFILE_ARN ignored: ${arn} is not an application inference profile ARN.`);
    return false;
  }
  const spec = PROFILE_MODELS[model];
  if (!spec) {
    log(`[config] BEDROCK_INFERENCE_PROFILE_ARN ignored: no profile settings for MODEL ${model}.`);
    return false;
  }

  const { efforts, ...entry } = spec;
  config.provider ??= {};
  config.provider["amazon-bedrock"] ??= {};
  config.provider["amazon-bedrock"].models ??= {};
  config.provider["amazon-bedrock"].models[model] = {
    ...entry,
    id: arn,
    variants: Object.fromEntries(
      efforts.map((effort) => [
        effort,
        { reasoningConfig: { type: "adaptive", maxReasoningEffort: effort, display: "summarized" } },
      ]),
    ),
  };
  console.log(`[config] ${model} routed through Bedrock profile ${arn}.`);
  return true;
}
