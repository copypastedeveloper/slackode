import prettyMs from "pretty-ms";
import { getActivityCosts, getStatsSummary, type StatsSummary } from "../db/turns.js";

/** Compact number formatter — 1234 → "1.2K", 1234567 → "1.2M". Native; no deps. */
const compactNum = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/**
 * Handle `stats` Slack commands.
 *
 * By default scopes to the channel the command was sent from. Pass `--all`
 * for a workspace-wide view, or `--channel #cid` for a specific other channel.
 *
 *   stats                  → current channel, last 24h
 *   stats --all            → workspace-wide overview
 *   stats --day|week|month → window selection (default: day)
 *   stats --user @uid      → that user's volume (still scoped to current channel
 *                            unless --all or --channel is also given)
 *   stats --channel #cid   → that specific channel
 *   stats --quality        → outcomes, latency, steps and reported cost by runtime
 *   stats --cost           → estimated spend by runtime and activity, including helpers
 *   stats --model <provider/model> → same quality report, exact model match
 *
 * Read-only — open to all users.
 */
export function handleStatsCommand(command: string, currentChannelId: string): string | null {
  const m = command.trim().match(/^stats\b(.*)$/i);
  if (!m) return null;
  const args = m[1].trim();
  // Reject incomplete filters instead of silently reporting the entire channel.
  const filters = [...args.matchAll(/(?:^|\s)--model\b(?:\s+([^\s]+))?/gi)];
  const modelKey = filters[0]?.[1];
  if (filters.length && (filters.length !== 1 || !modelKey || modelKey.length > 256 ||
      !/^[a-zA-Z0-9][\w.-]*\/[\w][\w.:/@+-]*$/.test(modelKey))) {
    return "Use one exact model ID, for example `stats --quality --model amazon-bedrock/us.anthropic.claude-opus-5-5`.";
  }

  const flags = parseFlags(modelKey ? args.replace(filters[0][0], "") : args);
  const window = pickWindow(flags);
  const sinceTs = Math.floor(Date.now() / 1000) - window.seconds;

  // Default scope: current channel. Override with `--all` or `--channel #other`.
  const effectiveChannelId = flags.all
    ? undefined
    : flags.channelId ?? currentChannelId;

  const query = { sinceTs, userId: flags.userId, channelId: effectiveChannelId, modelKey };
  if (flags.cost) return renderCosts(getActivityCosts(query), window.label, scopeLabel(flags, currentChannelId), modelKey);
  const summary = getStatsSummary(query);

  if (flags.quality || modelKey) return renderQuality(summary, window.label, scopeLabel(flags, currentChannelId), modelKey);
  if (flags.userId) return renderUser(summary, flags.userId, window.label, scopeLabel(flags, currentChannelId));
  // Show channel detail when user explicitly named one OR when we're scoped to the current channel.
  if (effectiveChannelId) return renderChannel(summary, effectiveChannelId, window.label);
  return renderOverview(summary, window.label);
}

function scopeLabel(flags: ParsedFlags, currentChannelId: string): string {
  if (flags.all) return "workspace-wide";
  if (flags.channelId) return `in <#${flags.channelId}>`;
  return `in <#${currentChannelId}>`;
}

interface ParsedFlags {
  scope: "day" | "week" | "month";
  userId?: string;
  channelId?: string;
  all: boolean;
  quality: boolean;
  cost: boolean;
}

function parseFlags(args: string): ParsedFlags {
  const flags: ParsedFlags = { scope: "day", all: false, quality: false, cost: false };
  // --week / --month / --day
  if (/--week\b/i.test(args)) flags.scope = "week";
  else if (/--month\b/i.test(args)) flags.scope = "month";
  else if (/--day\b/i.test(args)) flags.scope = "day";
  if (/--quality\b/i.test(args)) flags.quality = true;
  if (/(?:^|\s)--cost(?:\s|$)/i.test(args)) flags.cost = true;
  if (/--all\b/i.test(args)) flags.all = true;
  // --user @U123 or --user U123 — Slack expands mentions to <@U123>
  const userMatch = args.match(/--user\s+(?:<@([A-Z0-9]+)(?:\|[^>]+)?>|@?([A-Z0-9]+))/i);
  if (userMatch) flags.userId = userMatch[1] ?? userMatch[2];
  // --channel #C123 or --channel C123 — Slack expands mentions to <#C123|name>
  const chanMatch = args.match(/--channel\s+(?:<#([A-Z0-9]+)(?:\|[^>]+)?>|#?([A-Z0-9]+))/i);
  if (chanMatch) flags.channelId = chanMatch[1] ?? chanMatch[2];
  return flags;
}

function pickWindow(flags: ParsedFlags): { label: string; seconds: number } {
  switch (flags.scope) {
    case "week": return { label: "last 7 days", seconds: 7 * 24 * 60 * 60 };
    case "month": return { label: "last 30 days", seconds: 30 * 24 * 60 * 60 };
    default: return { label: "last 24 hours", seconds: 24 * 60 * 60 };
  }
}

function renderOverview(s: StatsSummary, windowLabel: string): string {
  if (s.totalTurns === 0) return `*Stats (${windowLabel})*\nNo activity yet.`;
  const lines = [
    `*Stats (${windowLabel})*`,
    `• ${plural(s.uniqueThreads, "thread")} from ${plural(s.uniqueUsers, "user")} across ${plural(s.uniqueChannels, "channel")}`,
    `• ${plural(s.totalTurns, "turn")} total (avg ${ratio(s.totalTurns, s.uniqueThreads, 1)} per thread)`,
  ];
  const outcomeLine = formatOutcomes(s.outcomeCounts, s.totalTurns);
  if (outcomeLine) lines.push(`• ${outcomeLine}`);
  if (s.latency.p50 !== null) lines.push(`• latency: p50 ${fmtMs(s.latency.p50)}, p95 ${fmtMs(s.latency.p95)}`);
  const tokenLine = formatTokensAndCost(s.totals);
  if (tokenLine) lines.push(`• ${tokenLine}`);
  if (s.topUsers.length > 0) {
    lines.push("", "*Top users (by threads)*");
    for (const u of s.topUsers) lines.push(`• <@${u.user_id}> — ${plural(u.threads, "thread")} (${plural(u.count, "turn")})`);
  }
  if (s.topChannels.length > 0) {
    lines.push("", "*Top channels (by threads)*");
    for (const c of s.topChannels) {
      const label = c.channel_name ? `#${c.channel_name}` : `<#${c.channel_id}>`;
      lines.push(`• ${label} — ${plural(c.threads, "thread")} (${plural(c.count, "turn")})`);
    }
  }
  return lines.join("\n");
}

function renderUser(s: StatsSummary, userId: string, windowLabel: string, scope: string): string {
  if (s.totalTurns === 0) return `*Stats for <@${userId}> ${scope} (${windowLabel})*\nNo activity yet.`;
  const lines = [
    `*Stats for <@${userId}> ${scope} (${windowLabel})*`,
    `• ${plural(s.uniqueThreads, "thread")} across ${plural(s.uniqueChannels, "channel")}`,
    `• ${plural(s.totalTurns, "turn")} total`,
  ];
  const outcomeLine = formatOutcomes(s.outcomeCounts, s.totalTurns);
  if (outcomeLine) lines.push(`• ${outcomeLine}`);
  if (s.latency.p50 !== null) lines.push(`• latency: p50 ${fmtMs(s.latency.p50)}, p95 ${fmtMs(s.latency.p95)}`);
  const tokenLine = formatTokensAndCost(s.totals);
  if (tokenLine) lines.push(`• ${tokenLine}`);
  if (s.topChannels.length > 0) {
    lines.push("", "*Channels used*");
    for (const c of s.topChannels) {
      const label = c.channel_name ? `#${c.channel_name}` : `<#${c.channel_id}>`;
      lines.push(`• ${label} — ${plural(c.threads, "thread")}`);
    }
  }
  return lines.join("\n");
}

function renderChannel(s: StatsSummary, channelId: string, windowLabel: string): string {
  if (s.totalTurns === 0) return `*Stats for <#${channelId}> (${windowLabel})*\nNo activity yet.`;
  const lines = [
    `*Stats for <#${channelId}> (${windowLabel})*`,
    `• ${plural(s.uniqueThreads, "thread")} from ${plural(s.uniqueUsers, "user")}`,
    `• ${plural(s.totalTurns, "turn")} total`,
  ];
  const outcomeLine = formatOutcomes(s.outcomeCounts, s.totalTurns);
  if (outcomeLine) lines.push(`• ${outcomeLine}`);
  if (s.latency.p50 !== null) lines.push(`• latency: p50 ${fmtMs(s.latency.p50)}, p95 ${fmtMs(s.latency.p95)}`);
  const tokenLine = formatTokensAndCost(s.totals);
  if (tokenLine) lines.push(`• ${tokenLine}`);
  if (s.topUsers.length > 0) {
    lines.push("", "*Top users*");
    for (const u of s.topUsers) lines.push(`• <@${u.user_id}> — ${plural(u.threads, "thread")}`);
  }
  return lines.join("\n");
}

function priceCoverage(row: { turns: number; priced: number; partial: number }) {
  return row.partial
    ? `${row.priced}/${row.turns} fully priced · ${plural(row.partial, "partial estimate")}`
    : `${row.priced}/${row.turns} priced`;
}

function renderCosts(report: ReturnType<typeof getActivityCosts>, windowLabel: string, scope: string, modelKey?: string) {
  const { rows, unknownModelTurns } = report;
  const labels = {
    qa: "Q&A", job: "Scheduled jobs", planning: "Planning", code: "Coding",
    enrich: "Ticket and URL lookups", description: "PR descriptions",
    shorten: "Slack shortening", context: "Repository context",
  };
  const lines = [`*Estimated model costs ${scope} (${windowLabel})*`];
  if (modelKey) lines.push("Model `" + modelKey + "`");
  if (unknownModelTurns) {
    lines.push(`${modelKey ? "Excluded" : "Includes"} ${plural(unknownModelTurns, "turn")} without a single recorded model.`);
  }
  if (!rows.length) return [...lines, modelKey ? "No matching turns." : "No activity yet."].join("\n");
  function summarize(group: typeof rows, total = false) {
    const turns = group.reduce((n, row) => n + row.turns, 0);
    const priced = group.reduce((n, row) => n + row.priced, 0);
    const partial = group.reduce((n, row) => n + row.partial, 0);
    const cost = group.reduce((n, row) => n + row.costUsd, 0);
    const steps = group.reduce((n, row) => n + row.steps, 0);
    const incomplete = group.reduce((n, row) => n + row.incomplete, 0);
    const details = [plural(turns, "turn")];
    if (steps) details.push(plural(steps, "step"));
    if (cost > 0) details.push(`$${cost.toFixed(4)} reported`);
    if (priced < turns) details.push(total && !partial ? plural(turns - priced, "turn") + " without a price" :
      priceCoverage({ turns, priced, partial }));
    if (incomplete) details.push(incomplete + " incomplete");
    return details.join(" · ");
  }
  lines.push(summarize(rows, true));
  for (const runtime of new Set(rows.map(row => row.runtime))) {
    const group = rows.filter(row => row.runtime === runtime);
    lines.push("", `*${runtime}*  ${summarize(group)}`);
    for (const row of group) {
      lines.push(`• ${row.activity && labels[row.activity] || "Unclassified"}  ${summarize([row])}`);
    }
  }
  return lines.join("\n");
}

function renderQuality(s: StatsSummary, windowLabel: string, scope: string, modelKey?: string): string {
  const lines = [`*Quality ${scope} (${windowLabel})*`];
  if (modelKey) lines.push("Model `" + modelKey + "`");
  if (s.unknownModelTurns) {
    lines.push(`${modelKey ? "Excluded" : "Includes"} ${plural(s.unknownModelTurns, "turn")} without a single recorded model.`);
  }
  if (s.totalTurns === 0) return [...lines, modelKey ? "No matching turns." : "No activity yet."].join("\n");
  lines.push(`• ${plural(s.uniqueThreads, "thread")} / ${plural(s.totalTurns, "turn")}`);
  for (const [outcome, n] of Object.entries(s.outcomeCounts).sort((a, b) => b[1] - a[1])) {
    const pct = Math.round((n / s.totalTurns) * 100);
    lines.push(`  • ${outcome}: ${n} (${pct}%)`);
  }
  if (s.latency.p50 !== null) lines.push("", `*Latency on success*`, `• p50: ${fmtMs(s.latency.p50)}`, `• p95: ${fmtMs(s.latency.p95)}`);
  if (s.steps.p50 !== null) lines.push("", `*Step counts on success*`, `• p50: ${s.steps.p50}`, `• p95: ${s.steps.p95}`);
  const tokenLine = formatTokensAndCost(s.totals);
  if (tokenLine) lines.push("", `*Usage*`, `• ${tokenLine}`);
  lines.push("", formatRuntimeCosts(s.runtimeCosts));
  for (const row of s.runtimeCosts) {
    const details: string[] = [];
    if (row.steps) details.push(plural(row.steps, "step"));
    if (row.toolCalls || row.steps) details.push(plural(row.toolCalls, "tool call"));
    if (row.cacheReadTokens || row.cacheWriteTokens) details.push(
      `cache ${fmtTokens(row.cacheReadTokens)} read / ${fmtTokens(row.cacheWriteTokens)} write`);
    if (details.length) lines.push(`• ${row.runtime} · ${details.join(" · ")}`);
  }
  if (s.cachePolicies.length) lines.push("", "*Harness Q&A by recorded cache policy*");
  for (const row of s.cachePolicies) {
    const details = [`${row.successful}/${row.turns} succeeded`, `${fmtTokens(row.reads)} read`,
      `${fmtTokens(row.fiveMinuteWrites)} written for 5m`, `${fmtTokens(row.hourWrites)} for 1h`];
    if (row.unknownWrites) details.push(`${fmtTokens(row.unknownWrites)} writes with unknown duration`);
    if (row.priced < row.turns) details.push(priceCoverage(row));
    else if (row.successful) details.push(`$${(row.costUsd / row.successful).toFixed(4)} per successful turn`);
    lines.push(`• *${row.policy}*  ${details.join(" · ")}`);
  }
  return lines.join("\n");
}

export function formatRuntimeCosts(costs: StatsSummary["runtimeCosts"]): string {
  const lines = ["*Estimated cost by runtime, including failed turns*"];
  for (const row of costs) {
    const parts = [`${row.successful}/${row.turns} succeeded`];
    if (row.costUsd > 0) parts.push(`$${row.costUsd.toFixed(4)} reported`);
    if (row.priced < row.turns) parts.push(priceCoverage(row));
    else if (row.successful) parts.push(`$${(row.costUsd / row.successful).toFixed(4)} per successful turn`);
    lines.push(`• *${row.runtime}*  ${parts.join(" · ")}`);
  }
  return lines.join("\n");
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function ratio(num: number, den: number, decimals: number): string {
  if (den === 0) return "—";
  return (num / den).toFixed(decimals);
}

export function formatTokensAndCost(t: StatsSummary["totals"]): string | null {
  if (!t.inputTokens && !t.outputTokens && !t.reasoningTokens && !t.cacheReadTokens && !t.cacheWriteTokens && !t.costUsd) return null;
  const parts: string[] = [];
  if (t.inputTokens > 0 || t.outputTokens > 0) {
    parts.push(`${fmtTokens(t.inputTokens)} in / ${fmtTokens(t.outputTokens)} out`);
  }
  if (t.reasoningTokens > 0) parts.push(`${fmtTokens(t.reasoningTokens)} reasoning`);
  if (t.cacheReadTokens > 0 || t.cacheWriteTokens > 0) {
    parts.push(`cache: ${fmtTokens(t.cacheReadTokens)} read, ${fmtTokens(t.cacheWriteTokens)} write`);
  }
  if (t.costUsd > 0) parts.push(`$${t.costUsd.toFixed(4)} estimated`);
  if (t.partialTurns) parts.push(plural(t.partialTurns, "partial estimate"));
  if (t.unpricedTurns) parts.push(`${plural(t.unpricedTurns, "turn")} without a price`);
  return parts.join(" · ");
}

function fmtTokens(n: number): string {
  return compactNum.format(n);
}

function formatOutcomes(outcomeCounts: Record<string, number>, total: number): string {
  const success = outcomeCounts.success ?? 0;
  const failures = total - success;
  if (failures === 0) return `all successful`;
  const pct = Math.round((failures / total) * 100);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(outcomeCounts)) {
    if (k === "success") continue;
    parts.push(`${v} ${k}`);
  }
  return `${success} success, ${parts.join(", ")} (${pct}% non-success)`;
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "—";
  return prettyMs(ms, { secondsDecimalDigits: 1, millisecondsDecimalDigits: 0 });
}
