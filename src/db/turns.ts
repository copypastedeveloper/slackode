import { getDb } from "./index.js";
import type { Mode } from "../agents/client.js";

// ── Turn analytics ──

export type TurnOutcome =
  | "success"
  | "interrupted"
  | "empty"
  | "aborted"
  | "timeout"
  | "too_long"
  | "provider_error"
  | "error";

export interface RecordTurnInput {
  userId: string;
  channelId: string;
  channelName?: string;
  threadKey?: string;
  sessionId?: string;
  /** Provider/model selected for this turn, including job and profile overrides. */
  modelKey?: string;
  /** The task performed. Agent names alone cannot distinguish phases or helpers. */
  activity?: Mode;
  agent?: string;
  repoName?: string;
  toolsEnabled?: string[];
  toolsUsed?: Array<{ name: string; calls: number }>;
  skillsUsed?: string[];
  questionChars?: number;
  responseChars?: number;
  durationMs?: number;
  stepCount?: number;
  outcome: TurnOutcome;
  outcomeDetail?: string;
  compacted?: boolean;
  /** Summed across step-finish events in the turn (includes pre-compaction work). */
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cachePolicy?: string;
  /** Subset of cacheWriteTokens. Null when the provider omitted the duration breakdown. */
  cacheWrite1hTokens?: number | null;
  /** Summed dollar cost across step-finish events in the turn. */
  costUsd?: number | null;
  /** The measured portion is still useful when a request has no final usage. */
  incompleteUsage?: boolean;
}

/**
 * Record one turn (question/answer round) for analytics.
 * Safe to call from any return path in askQuestion. Swallows errors so analytics
 * never fail the user-visible response.
 */
export function recordTurn(input: RecordTurnInput): number | bigint | undefined {
  try {
    const unknownDuration = (input.cachePolicy === "mixed" || input.cachePolicy === "1h") &&
      !!input.cacheWriteTokens && input.cacheWrite1hTokens == null;
    return getDb().prepare(`
      INSERT INTO turns (
        user_id, channel_id, channel_name, thread_key, session_id, model_key,
        agent, repo_name, tools_enabled, tools_used, skills_used,
        question_chars, response_chars, duration_ms, step_count,
        outcome, outcome_detail, compacted,
        input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cache_policy, cache_write_1h_tokens, cost_usd, activity, incomplete_usage
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?
      )
    `).run(
      input.userId,
      input.channelId,
      input.channelName ?? null,
      input.threadKey ?? null,
      input.sessionId ?? null,
      input.modelKey ?? null,
      input.agent ?? null,
      input.repoName ?? null,
      input.toolsEnabled && input.toolsEnabled.length > 0 ? input.toolsEnabled.join(",") : null,
      input.toolsUsed && input.toolsUsed.length > 0 ? JSON.stringify(input.toolsUsed) : null,
      input.skillsUsed && input.skillsUsed.length > 0 ? JSON.stringify(input.skillsUsed) : null,
      input.questionChars ?? null,
      input.responseChars ?? null,
      input.durationMs ?? null,
      input.stepCount ?? null,
      input.outcome,
      input.outcomeDetail ?? null,
      input.compacted ? 1 : 0,
      input.inputTokens ?? null,
      input.outputTokens ?? null,
      input.reasoningTokens ?? null,
      input.cacheReadTokens ?? null,
      input.cacheWriteTokens ?? null,
      input.cachePolicy ?? null,
      input.cacheWrite1hTokens ?? null,
      unknownDuration ? null : input.costUsd ?? null,
      input.activity ?? null,
      input.incompleteUsage === undefined ? null : Number(input.incompleteUsage),
    ).lastInsertRowid;
  } catch (err) {
    console.warn("[turns] recordTurn failed:", err);
  }
}

/** Called in the same transaction as the answer. Rollback preserves the
 * separate usage record, including the cost of the interrupted attempt. */
export function acknowledgeTurn(id: number | bigint, sessionId: string, outcome: "success" | "timeout") {
  try {
    getDb().prepare("UPDATE turns SET outcome=? WHERE id=? AND session_id=? AND outcome='interrupted'")
      .run(outcome, id, sessionId);
  } catch {
    console.warn("[turns] Could not mark the recorded turn acknowledged");
  }
}

// ── Stats queries ──

export interface Pricing {
  priced: number;
  partial: number;
  costUsd: number;
}

// Older records have no completeness flag. Preserve their original classification.
// A known subtotal contributes to spend, never to a fully priced success average.
const pricingSql = `COUNT(CASE WHEN cost_usd > 0 AND incomplete_usage IS NOT 1 THEN 1 END) AS priced,
  COUNT(CASE WHEN cost_usd > 0 AND incomplete_usage = 1 THEN 1 END) AS partial,
  TOTAL(cost_usd) AS costUsd`;

export interface StatsSummary {
  /** Number of distinct threads (conversations). Default headline metric. */
  uniqueThreads: number;
  /** Total turn rows in the window — usually higher than uniqueThreads since most threads have multiple turns. */
  totalTurns: number;
  uniqueUsers: number;
  uniqueChannels: number;
  outcomeCounts: Record<string, number>;
  /** Unattributed turns within the same scope and window, before any model filter. */
  unknownModelTurns: number;
  cachePolicies: Array<Pricing & {
    policy: string; turns: number; successful: number;
    reads: number; fiveMinuteWrites: number; hourWrites: number; unknownWrites: number;
  }>;
  runtimeCosts: Array<Pricing & {
    runtime: "Harness" | "OpenCode" | "Unknown";
    turns: number;
    successful: number;
    steps: number;
    toolCalls: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  }>;
  /** [{ user_id, count, threads }] top N — count is turns; threads is distinct thread_key. */
  topUsers: Array<{ user_id: string; count: number; threads: number }>;
  /** [{ channel_id, channel_name, count, threads }] top N */
  topChannels: Array<{ channel_id: string; channel_name: string | null; count: number; threads: number }>;
  /** Latency percentiles in ms across successful turns only */
  latency: { p50: number | null; p95: number | null };
  /** Step-count percentiles across successful turns */
  steps: { p50: number | null; p95: number | null };
  /** Summed tokens + cost across all turns in the window (success or not). */
  totals: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    unpricedTurns: number;
    partialTurns: number;
  };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[idx];
}

interface TurnFilter {
  sinceTs: number;
  userId?: string;
  channelId?: string;
  modelKey?: string;
}

function turnFilter(opts: TurnFilter, includeHelpers = false) {
  const whereClauses = ["ts >= ?"];
  const whereParams: Array<string | number> = [opts.sinceTs];
  // Existing reports counted Q&A and jobs. Preserve their denominator and
  // keep older rows, whose activity was never recorded.
  if (!includeHelpers) whereClauses.push("(activity IS NULL OR activity IN ('qa', 'job'))");
  // A repository name can coincide with a channel ID. Only count background
  // generation in the installation-wide report.
  else if (opts.userId || opts.channelId) whereClauses.push("activity IS NOT 'context'");
  if (opts.userId) { whereClauses.push("user_id = ?"); whereParams.push(opts.userId); }
  if (opts.channelId) { whereClauses.push("channel_id = ?"); whereParams.push(opts.channelId); }
  if (opts.modelKey) { whereClauses.push("model_key = ?"); whereParams.push(opts.modelKey); }
  const where = whereClauses.join(" AND ");
  return { where, whereParams };
}

function unknownModels(opts: TurnFilter, includeHelpers = false) {
  const scope = turnFilter({ ...opts, modelKey: undefined }, includeHelpers);
  return getDb().prepare(`SELECT count(*) FROM turns WHERE ${scope.where} AND model_key IS NULL`)
    .pluck().get(...scope.whereParams) as number;
}

const runtimeSql = `CASE WHEN session_id GLOB 'harness_*' THEN 'Harness'
                        WHEN session_id GLOB 'ses_*' THEN 'OpenCode'
                        ELSE 'Unknown' END`;

/** Group actual model turns, including repeat calls for the same user message.
 * No successful-answer denominator here. A helper can succeed when its parent fails. */
export function getActivityCosts(opts: TurnFilter) {
  const { where, whereParams } = turnFilter(opts, true);
  const rows = getDb().prepare(`
    SELECT ${runtimeSql} AS runtime, activity, COUNT(*) AS turns,
           ${pricingSql}, TOTAL(step_count) AS steps,
           SUM(outcome != 'success') AS incomplete
    FROM turns WHERE ${where}
    GROUP BY runtime, activity ORDER BY runtime, costUsd DESC, activity
  `).all(...whereParams) as Array<Pricing & {
    runtime: StatsSummary["runtimeCosts"][number]["runtime"]; activity: Mode | null;
    turns: number; steps: number; incomplete: number;
  }>;
  return { rows, unknownModelTurns: unknownModels(opts, true) };
}

/** Shared accounting for quality reports and scheduled jobs, including failed attempts. */
export function getTurnUsage(opts: TurnFilter) {
  const db = getDb();
  const { where, whereParams } = turnFilter(opts);
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalTurns,
      COUNT(DISTINCT thread_key) AS uniqueThreads,
      COUNT(DISTINCT user_id) AS uniqueUsers,
      COUNT(DISTINCT channel_id) AS uniqueChannels,
      COALESCE(SUM(input_tokens), 0) AS inputTokens,
      COALESCE(SUM(output_tokens), 0) AS outputTokens,
      COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens,
      COALESCE(SUM(cost_usd), 0) AS costUsd
    FROM turns WHERE ${where}
  `).get(...whereParams) as {
    totalTurns: number; uniqueThreads: number; uniqueUsers: number; uniqueChannels: number;
    inputTokens: number; outputTokens: number; reasoningTokens: number;
    cacheReadTokens: number; cacheWriteTokens: number; costUsd: number;
  };

  // Use the recorded session, since the current rollout can differ from the
  // one that handled the turn. Both clients can return zero for unknown cost.
  const outcomeRows = db.prepare(`
    SELECT ${runtimeSql} AS runtime,
           outcome, COUNT(*) AS n, ${pricingSql},
           TOTAL(step_count) AS steps, TOTAL(cache_read_tokens) AS cacheReadTokens,
           TOTAL(cache_write_tokens) AS cacheWriteTokens,
           TOTAL((SELECT TOTAL(tool.value ->> '$.calls')
             FROM json_each(CASE WHEN json_valid(tools_used) THEN tools_used END) tool
             WHERE tool.type = 'object')) AS toolCalls
    FROM turns WHERE ${where} GROUP BY runtime, outcome ORDER BY runtime, outcome
  `).all(...whereParams) as Array<Pricing & {
    runtime: StatsSummary["runtimeCosts"][number]["runtime"]; outcome: string; n: number;
    steps: number; toolCalls: number; cacheReadTokens: number; cacheWriteTokens: number;
  }>;
  const outcomeCounts: Record<string, number> = {};
  const runtimeCosts: StatsSummary["runtimeCosts"] = [];
  let unpricedTurns = 0, partialTurns = 0;
  for (const r of outcomeRows) {
    outcomeCounts[r.outcome] = (outcomeCounts[r.outcome] ?? 0) + r.n;
    let group = runtimeCosts.find(row => row.runtime === r.runtime);
    if (!group) {
      group = { runtime: r.runtime, turns: 0, successful: 0, priced: 0, partial: 0, costUsd: 0,
        steps: 0, toolCalls: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      runtimeCosts.push(group);
    }
    group.turns += r.n;
    if (r.outcome === "success") group.successful += r.n;
    group.priced += r.priced;
    group.partial += r.partial;
    group.costUsd += r.costUsd;
    group.steps += r.steps;
    group.toolCalls += r.toolCalls;
    group.cacheReadTokens += r.cacheReadTokens;
    group.cacheWriteTokens += r.cacheWriteTokens;
    unpricedTurns += r.n - r.priced - r.partial;
    partialTurns += r.partial;
  }

  return {
    uniqueThreads: totals.uniqueThreads,
    totalTurns: totals.totalTurns,
    uniqueUsers: totals.uniqueUsers,
    uniqueChannels: totals.uniqueChannels,
    outcomeCounts,
    runtimeCosts,
    totals: {
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      costUsd: totals.costUsd,
      unpricedTurns, partialTurns,
    },
  };
}

/** Add latency, step counts and rankings only when the caller needs them. */
export function getStatsSummary(opts: TurnFilter & { topN?: number }): StatsSummary {
  const db = getDb();
  const topN = opts.topN ?? 5;
  const { where, whereParams } = turnFilter(opts);
  const usage = getTurnUsage(opts);
  // Keep policies comparable within one provider/model. Older and non-Q&A
  // turns still appear in the runtime totals but have no recorded policy.
  const cachePolicies = opts.modelKey ? db.prepare(`
    SELECT cache_policy AS policy, COUNT(*) AS turns, SUM(outcome='success') AS successful,
      ${pricingSql},
      TOTAL(cache_read_tokens) AS reads, TOTAL(cache_write_1h_tokens) AS hourWrites,
      TOTAL(cache_write_tokens-cache_write_1h_tokens) AS fiveMinuteWrites,
      TOTAL(CASE WHEN cache_write_1h_tokens IS NULL THEN cache_write_tokens END) AS unknownWrites
    FROM turns WHERE ${where} AND session_id GLOB 'harness_*'
      AND cache_policy IN ('5m','mixed','1h','off')
    GROUP BY cache_policy ORDER BY cache_policy
  `).all(...whereParams) as StatsSummary["cachePolicies"] : [];
  const unknownModelTurns = unknownModels(opts);
  const topUsers = db.prepare(`
    SELECT user_id, COUNT(*) AS count, COUNT(DISTINCT thread_key) AS threads
    FROM turns WHERE ${where}
    GROUP BY user_id ORDER BY threads DESC, count DESC LIMIT ?
  `).all(...whereParams, topN) as Array<{ user_id: string; count: number; threads: number }>;

  const topChannels = db.prepare(`
    SELECT channel_id, MAX(channel_name) AS channel_name, COUNT(*) AS count, COUNT(DISTINCT thread_key) AS threads
    FROM turns WHERE ${where}
    GROUP BY channel_id ORDER BY threads DESC, count DESC LIMIT ?
  `).all(...whereParams, topN) as Array<{ channel_id: string; channel_name: string | null; count: number; threads: number }>;

  const durations = db.prepare(`
    SELECT duration_ms FROM turns
    WHERE ${where} AND outcome = 'success' AND duration_ms IS NOT NULL
    ORDER BY duration_ms ASC
  `).all(...whereParams) as Array<{ duration_ms: number }>;
  const sortedDur = durations.map((r) => r.duration_ms);

  const steps = db.prepare(`
    SELECT step_count FROM turns
    WHERE ${where} AND outcome = 'success' AND step_count IS NOT NULL
    ORDER BY step_count ASC
  `).all(...whereParams) as Array<{ step_count: number }>;
  const sortedSteps = steps.map((r) => r.step_count);

  return {
    ...usage,
    unknownModelTurns,
    cachePolicies,
    topUsers,
    topChannels,
    latency: { p50: percentile(sortedDur, 0.5), p95: percentile(sortedDur, 0.95) },
    steps: { p50: percentile(sortedSteps, 0.5), p95: percentile(sortedSteps, 0.95) },
  };
}
