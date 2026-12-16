import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getEnabledTools, getToolKey, getOAuthAccessToken, parseAllowedTools } from "./sessions.js";
import { ensureFreshToken } from "./mcp/oauth-refresh.js";
import { setActiveTools } from "./active-tools.js";
import { listSurfaces } from "./surfaces/registry.js";
import { NO_SCHEDULER_AGENT } from "./constants.js";
import { applyBedrockInferenceProfile } from "./bedrock-profile.js";

/** Path to the pristine base config (without MCP injections). */
const BASE_CONFIG_PATH = process.env.BASE_CONFIG_PATH ?? "/app/opencode.json";

export type ConfigMode = "qa" | "code";

/**
 * Reads the pristine base opencode.json, applies the PROVIDER/MODEL,
 * injects MCP server entries and agent variants for all enabled tools
 * (with keys available), and writes the result to the repo dir.
 *
 * @param mode - "qa" (default): read-only build agent. "code": write-enabled code agent.
 *
 * Always starts from the base config so restarts don't accumulate entries.
 */
export async function writeOpencodeConfig(repoDir: string, mode: ConfigMode = "qa"): Promise<void> {
  const config = JSON.parse(readFileSync(BASE_CONFIG_PATH, "utf-8"));

  // Apply provider/model from env (same as the sed in entrypoint.sh)
  const provider = process.env.PROVIDER ?? "github-copilot";
  const model = process.env.MODEL ?? "claude-sonnet-4.6";
  config.model = `${provider}/${model}`;

  // Optional: send MODEL through a Bedrock application inference profile so
  // its spend can be attributed by tag. MODEL stays the catalog ID.
  const profileArn = process.env.BEDROCK_INFERENCE_PROFILE_ARN;
  const jobsModelRef = process.env.JOBS_MODEL
    ? (process.env.JOBS_MODEL.includes("/") ? process.env.JOBS_MODEL : `${provider}/${process.env.JOBS_MODEL}`)
    : config.model;
  if (applyBedrockInferenceProfile(config, provider, model, profileArn) && jobsModelRef !== config.model) {
    console.warn(`[config] JOBS_MODEL ${jobsModelRef} differs from MODEL, so scheduled jobs bypass the inference profile.`);
  }

  // Scheduled jobs can run on a cheaper model and/or a lower reasoning-effort
  // variant — unattended recipes don't need the flagship thinking hard.
  // Unset = inherit config.model at its default variant.
  const jobsModel = process.env.JOBS_MODEL;
  const jobsVariant = process.env.JOBS_VARIANT; // minimal | low | medium | high
  if (config.agent?.job) {
    if (jobsModel) {
      config.agent.job.model = jobsModel.includes("/") ? jobsModel : `${provider}/${jobsModel}`;
    }
    if (jobsVariant) {
      config.agent.job.variant = jobsVariant;
    }
    if (jobsModel || jobsVariant) {
      console.log(`[config] job agent model: ${config.agent.job.model ?? config.model}${jobsVariant ? ` (variant: ${jobsVariant})` : ""}`);
    }
  }

  // Disable opencode's git snapshot feature. Snapshots track file edits, but this is a
  // read-only Q&A/agent that never edits the repo — so they're pure overhead. Worse, the
  // snapshot git ops race slackode's background repo-sync (git pull) in the same checkout,
  // and intermittently hang the session at "snapshot initialized" (left stale index.lock
  // files in prod). Turning it off removes that whole failure mode.
  config.snapshot = false;

  // Enable opencode's NATIVE skill support. Per the opencode docs, it scans
  // .claude/skills/<name>/SKILL.md (among others) from cwd up to the git root and skills are
  // enabled by default — but the base config disables them (`skill: false` + permission deny)
  // as part of the read-only lockdown. We re-enable just `skill` so the agent natively loads
  // the repo's skills (write/edit/task stay denied → still read-only). The `build` Q&A agent
  // enables it here so all generated build-* variants inherit it.
  config.tools = config.tools || {};
  config.tools.skill = true;
  if (config.permission) config.permission.skill = { "*": "allow" };
  if (config.agent?.build) {
    config.agent.build.tools = { ...config.agent.build.tools, skill: true };
    if (config.agent.build.permission) config.agent.build.permission.skill = { "*": "allow" };
  }

  const tools = getEnabledTools();
  const enabled: string[] = [];

  for (const tool of tools) {
    let key: string | undefined;

    if (tool.auth_type === "oauth") {
      // For OAuth tools, try to get a fresh access token
      key = await ensureFreshToken(tool.name, tool.mcp_url ?? "");
      if (!key) {
        console.log(`[config] ${tool.name} skipped (OAuth not authorized yet).`);
        continue;
      }
    } else {
      key = getToolKey(tool);
      // Remote tools with api_key auth require a key — skip if missing.
      if (tool.mcp_type === "remote" && !key) {
        console.log(`[config] ${tool.name} skipped (no API key set).`);
        continue;
      }
    }

    enabled.push(tool.name);

    // Build MCP server entry
    config.mcp = config.mcp || {};

    if (tool.mcp_type === "remote") {
      const headerPrefix = tool.mcp_header_auth || "Bearer";
      config.mcp[tool.name] = {
        type: "remote",
        url: tool.mcp_url,
        headers: { Authorization: `${headerPrefix} ${key}` },
        enabled: true,
      };
    } else if (tool.mcp_type === "local") {
      const command: string[] = tool.mcp_command
        ? JSON.parse(tool.mcp_command)
        : [];
      const entry: Record<string, unknown> = {
        type: "local",
        command,
        enabled: true,
      };
      if (key && tool.mcp_env_passthrough && tool.env_var) {
        entry.environment = { [tool.env_var]: key };
      }
      config.mcp[tool.name] = entry;
    }

    console.log(`[config] ${tool.name} configured (${tool.mcp_type}, auth: ${tool.auth_type}).`);

    // Disable this tool's MCP tools globally (agents opt in via variants)
    config.tools[`${tool.name}*`] = false;
  }

  // Always register the built-in scheduler MCP server so the conversational
  // agent can create/edit scheduled jobs. Deliberately NOT enabled for the
  // `job` agent — unattended runs must not create or edit jobs.
  config.mcp = config.mcp || {};
  const mcpDistDir = process.env.MCP_DIST_DIR ?? "/app/dist";
  config.mcp.scheduler = {
    type: "local",
    command: ["node", `${mcpDistDir}/mcp/scheduler-server.js`],
    enabled: true,
    environment: {
      ...(process.env.SESSIONS_DB_PATH ? { SESSIONS_DB_PATH: process.env.SESSIONS_DB_PATH } : {}),
      ...(process.env.JOBS_DEFAULT_TZ ? { JOBS_DEFAULT_TZ: process.env.JOBS_DEFAULT_TZ } : {}),
    },
  };
  config.tools["scheduler*"] = true;
  for (const agentName of Object.keys(config.agent)) {
    if (config.agent[agentName].tools) {
      config.agent[agentName].tools["scheduler*"] = agentName !== "job";
    }
  }
  console.log("[config] Scheduler MCP server configured.");

  // Always register the built-in knowledge MCP server (local stdio, no API key needed).
  config.mcp.knowledge = {
    type: "local",
    command: ["node", `${mcpDistDir}/mcp/knowledge-server.js`],
    enabled: true,
    environment: {
      ...(process.env.SESSIONS_DB_PATH ? { SESSIONS_DB_PATH: process.env.SESSIONS_DB_PATH } : {}),
      ...(process.env.KNOWLEDGE_DIR ? { KNOWLEDGE_DIR: process.env.KNOWLEDGE_DIR } : {}),
      ...(process.env.LANCE_DIR ? { LANCE_DIR: process.env.LANCE_DIR } : {}),
      // Model cache needs a writable dir — must match Dockerfile pre-cache path
      HF_CACHE_DIR: "/home/appuser/.local/share/opencode/huggingface",
    },
  };
  // Enable knowledge tools globally and for each named agent
  config.tools["knowledge*"] = true;
  for (const agentName of Object.keys(config.agent)) {
    if (config.agent[agentName].tools) {
      config.agent[agentName].tools["knowledge*"] = true;
    }
  }
  console.log("[config] Knowledge MCP server configured.");

  setActiveTools(enabled);

  // Per-server tool allowlists: name -> allowed tool names/globs (empty = all).
  const allowMap = new Map<string, string[]>();
  for (const t of tools) allowMap.set(t.name, parseAllowedTools(t.allowed_tools));

  // Add the tool-enable keys for one MCP server to an agent's tool overrides.
  // With no allowlist, enable the whole server (`name*`). With an allowlist,
  // enable only the specific `name_<tool>` keys — the global `name*: false`
  // disables the rest, and opencode's last-matching-rule-wins means the
  // agent's specific `true` re-enables just those.
  const addToolEnables = (overrides: Record<string, boolean>, name: string): void => {
    const allowed = allowMap.get(name) ?? [];
    if (allowed.length === 0) {
      overrides[`${name}*`] = true;
    } else {
      for (const tool of allowed) {
        overrides[tool.startsWith(`${name}_`) ? tool : `${name}_${tool}`] = true;
      }
    }
  };

  // Q&A agent variant with a subset of the MCP tools, optionally without the scheduler.
  const buildAgent = config.agent.build;
  const addQaVariant = (name: string, subset: string[], scheduling: boolean): void => {
    const toolOverrides: Record<string, boolean> = {};
    for (const t of subset) addToolEnables(toolOverrides, t);
    if (!scheduling) toolOverrides["scheduler*"] = false;
    const traits = [subset.length > 0 && `with ${subset.join(", ")} tools`, !scheduling && "without scheduling"];
    config.agent[name] = {
      description: [buildAgent.description, ...traits.filter(Boolean)].join(" "),
      tools: { ...buildAgent.tools, ...toolOverrides },
      permission: {
        ...buildAgent.permission,
        external_directory: {
          "/app/repos/*": "allow",
        },
      },
    };
  };
  // Only generated when a registered surface (src/surfaces/registry.ts) can't schedule.
  const noScheduler = Boolean(buildAgent) && listSurfaces().some((s) => !s.scheduling);
  if (noScheduler) addQaVariant(NO_SCHEDULER_AGENT, [], false);

  if (enabled.length === 0) {
    console.log("[config] No tool API keys configured.");
  } else {
    // Generate agent variants for every non-empty subset of enabled tools.
    // E.g. [linear, sentry] -> build-linear, build-sentry, build-linear-sentry
    // (and build-noscheduler-linear, ... when needed).
    const count = enabled.length;
    for (let mask = 1; mask < (1 << count); mask++) {
      const subset = enabled.filter((_, i) => mask & (1 << i)).sort();
      addQaVariant(`build-${subset.join("-")}`, subset, true);
      if (noScheduler) addQaVariant(`${NO_SCHEDULER_AGENT}-${subset.join("-")}`, subset, false);
    }
    console.log(`[config] Generated agent variants for: ${enabled.join(", ")}`);

    // Mirror the variants for the job agent (job-linear, job-linear-sentry, ...)
    // so scheduled jobs inherit the MCP tool access of their target channel.
    // Spreading the job agent keeps its lockdown (no write/edit/question, no
    // scheduler*) and its model/variant overrides.
    const jobAgent = config.agent.job;
    if (jobAgent) {
      for (let mask = 1; mask < (1 << count); mask++) {
        const subset = enabled.filter((_, i) => mask & (1 << i)).sort();
        const toolOverrides: Record<string, boolean> = {};
        for (const t of subset) addToolEnables(toolOverrides, t);
        config.agent[`job-${subset.join("-")}`] = {
          ...jobAgent,
          description: `${jobAgent.description} with ${subset.join(", ")} tools`,
          tools: { ...jobAgent.tools, ...toolOverrides },
        };
      }
    }

    // Create a single enrich agent variant with ALL MCP tools enabled.
    // This is used for fast context enrichment before coding sessions.
    const enrichAgent = config.agent.enrich;
    if (enrichAgent) {
      const allToolOverrides: Record<string, boolean> = {};
      for (const t of enabled) addToolEnables(allToolOverrides, t);
      config.agent.enrich = {
        ...enrichAgent,
        tools: { ...enrichAgent.tools, ...allToolOverrides },
      };
    }
  }

  // In code mode, switch to the write-enabled "code" agent and enable write tools
  if (mode === "code") {
    config.default_agent = "code";
    config.tools.write = true;
    config.tools.edit = true;
    config.tools.patch = true;
    config.permission.edit = { "*": "allow" };
    config.permission.write = { "*": "allow" };
    console.log("[config] Code mode: write tools enabled, default agent = code");
  }

  const outPath = path.join(repoDir, "opencode.json");
  writeFileSync(outPath, JSON.stringify(config, null, 2));
  console.log(`[config] opencode.json written to ${outPath}`);
}
