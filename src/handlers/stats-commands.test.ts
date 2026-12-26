import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.SESSIONS_DB_PATH = ":memory:";
const { getDb, closeDb } = await import("../db/index.js");
const { recordTurn, getStatsSummary } = await import("../db/turns.js");
const { handleStatsCommand } = await import("./stats-commands.js");
assert.equal(getDb().name, ":memory:");
after(closeDb);

test("cost includes helper calls and failed work once, without inflating primary turn statistics", () => {
  const modelKey = "amazon-bedrock/us.anthropic.claude-opus-5-5";
  const turn = { userId: "U10", channelId: "C10", threadKey: "thread", sessionId: "harness_test",
    modelKey, outcome: "success", stepCount: 2, costUsd: 0.05 } as const;
  recordTurn({ ...turn, activity: "qa" });
  recordTurn({ ...turn, activity: "shorten", costUsd: 0.01 });
  recordTurn({ ...turn, activity: "planning", costUsd: 0.07 });
  recordTurn({ ...turn, activity: "code", costUsd: 0.25 });
  recordTurn({ ...turn, activity: "code", costUsd: 0.04, outcome: "interrupted" });
  recordTurn({ ...turn, activity: "code", costUsd: undefined, outcome: "aborted" });
  recordTurn({ ...turn, activity: "enrich", sessionId: "ses_extra", costUsd: 0.02 });
  recordTurn({ ...turn, activity: "description", sessionId: "ses_extra", costUsd: 0.03 });
  recordTurn({ ...turn, activity: "job", userId: "job::x", costUsd: 5 });
  recordTurn({ ...turn, activity: "context", userId: "system", costUsd: 8 });
  recordTurn({ ...turn, activity: "code", channelId: "C11", costUsd: 9 });
  recordTurn({ ...turn, activity: "code", modelKey: undefined, costUsd: 10 });
  recordTurn({ ...turn, activity: "code", modelKey: "other/opus", costUsd: 20 });
  recordTurn({ ...turn, sessionId: "ses_prior", costUsd: 0.09 });
  const report = handleStatsCommand("stats --cost --model " + modelKey + " --user U10 --week", "C10")!;
  assert.match(report, /Excluded 1 turn without a single recorded model/);
  assert.match(report, /9 turns.*\$0\.5600.*1 turn without a price/);
  assert.match(report, /Harness\*.*\$0\.4200/);
  assert.match(report, /Coding.*3 turns.*6 steps.*\$0\.2900.*2\/3 priced/);
  assert.match(report, /OpenCode\*.*\$0\.1400/);
  assert.match(report, /Unclassified.*\$0\.0900/);
  assert.doesNotMatch(report, /harness_test|ses_extra|session|per successful|Repository context|Scheduled job/);
  const quality = handleStatsCommand("stats --model " + modelKey + " --user U10", "C10")!;
  assert.match(quality, /1 thread \/ 2 turns/);
  assert.match(quality, /\$0\.1400 estimated/);
  assert.doesNotMatch(quality, /Excluded/);
  assert.match(handleStatsCommand("stats --cost", "C10")!, /Scheduled job.*\$5\.0000/);
  assert.doesNotMatch(handleStatsCommand("stats --cost", "C10")!, /Repository context/);
  assert.match(handleStatsCommand("stats --all --cost", "C10")!, /Repository context.*\$8\.0000/);
  assert.match(handleStatsCommand("stats --cost --model other/missing", "C10")!, /No matching turns/);
});

test("schedule show separates engines and omits the per-success average for partial pricing", async () => {
  const { createJob } = await import("../db/jobs.js");
  const { handleScheduleCommand } = await import("./schedule-commands.js");
  const job = createJob({ name: "costs", createdBy: "owner", channelId: "C5",
    kind: "watcher", cron: "0 9 * * *", prompt: "check", nextRunAt: 100 });
  const base = { userId: "job::costs", channelId: "C5", outcome: "success" } as const;
  recordTurn({ ...base, sessionId: "ses_old", costUsd: 99 });
  getDb().prepare("UPDATE turns SET ts = ? WHERE session_id = ?").run(job.created_at - 1, "ses_old");
  recordTurn({ ...base, sessionId: "ses_a", costUsd: 0.08 });
  recordTurn({ ...base, sessionId: "ses_b", outcome: "timeout" });
  recordTurn({ ...base, sessionId: "harness_a", costUsd: 0.06, cacheWriteTokens: 200 });
  recordTurn({ ...base, sessionId: "harness_b", outcome: "error", costUsd: 0.01 });
  recordTurn({ ...base, userId: "job::other", sessionId: "harness_other", costUsd: 50 });
  const report = await handleScheduleCommand("schedule show costs", "C5", "owner",
    {} as Parameters<typeof handleScheduleCommand>[3]);
  assert.match(report!, /4 model turns .*200 write.*\$0\.1500 estimated · 1 turn without a price/);
  assert.match(report!, /Harness\* +1\/2 succeeded · \$0\.0700 reported · \$0\.0700 per successful turn/);
  assert.match(report!, /OpenCode\* +1\/2 succeeded · \$0\.0800 reported · 1\/2 priced/);
  assert.equal(report!.match(/per successful turn/g)?.length, 1);
});

test("quality reports split runtime costs by recorded session, counting priced failures once", () => {
  const input = { userId: "U1", channelId: "C1", outcome: "success" } as const;
  recordTurn({ ...input, sessionId: "harness_abc", costUsd: 0.05 });
  recordTurn({ ...input, sessionId: "harness_abc", outcome: "timeout", costUsd: 0.01 });
  recordTurn({ ...input, sessionId: "ses_123", costUsd: 0.08 });
  recordTurn({ ...input, sessionId: "ses_123", outcome: "provider_error", costUsd: 0 });
  recordTurn({ ...input, sessionId: "ses_123", outcome: "aborted" });
  recordTurn({ ...input, channelId: "C2", sessionId: "harness_other", costUsd: 100 });
  recordTurn({ ...input, userId: "U2", sessionId: "ses_other", costUsd: 200 });

  const stats = getStatsSummary({ sinceTs: 0, channelId: "C1", userId: "U1" });
  assert.deepEqual(stats.outcomeCounts, { success: 2, timeout: 1, provider_error: 1, aborted: 1 });
  assert.equal(stats.totals.unpricedTurns, 2);
  const report = handleStatsCommand("stats --quality --user <@U1>", "C1")!;
  assert.match(report, /\$0\.1400 estimated · 2 turns without a price/);
  assert.match(report, /Harness\* +1\/2 succeeded · \$0\.0600 reported · \$0\.0600 per successful turn/);
  assert.match(report, /OpenCode\* +1\/3 succeeded · \$0\.0800 reported · 1\/3 priced/);
  assert.equal(report.match(/per successful turn/g)?.length, 1);
  assert.doesNotMatch(report, /harness_abc|ses_123|U2/);
});

test("unknown sessions and entirely failed runs cannot imply a cost per success", () => {
  recordTurn({ userId: "U1", channelId: "C3", outcome: "error", costUsd: 0.125, reasoningTokens: 50 });
  recordTurn({ userId: "U1", channelId: "C3", outcome: "empty", sessionId: "harness_2", cacheReadTokens: 80 });
  const report = handleStatsCommand("stats --quality", "C3")!;
  assert.match(report, /Unknown\* +0\/1 succeeded · \$0\.1250 reported/);
  assert.match(report, /Harness\* +0\/1 succeeded · 0\/1 priced/);
  assert.match(report, /50 reasoning/);
  assert.match(report, /80 read/);
  assert.doesNotMatch(report, /per successful turn|OpenCode|Infinity/);
  assert.match(handleStatsCommand("stats --quality", "C4")!, /No activity/);
});

test("model comparison filters the entire report and discloses unlabelled history within scope", () => {
  const modelKey = "amazon-bedrock/us.anthropic.claude-opus-5-5";
  const base = { userId: "U5", channelId: "C6", outcome: "success", modelKey, stepCount: 3,
    durationMs: 500, toolsUsed: [{ name: "read", calls: 1 }, { name: "search", calls: 2 }] } as const;
  const turn = { ...base, toolsUsed: [...base.toolsUsed] };
  recordTurn({ ...turn, sessionId: "harness_5", costUsd: 0.07, cacheReadTokens: 100, cacheWriteTokens: 80 });
  recordTurn({ ...turn, sessionId: "harness_6", costUsd: 0.01, outcome: "timeout", cacheReadTokens: 220 });
  recordTurn({ ...turn, sessionId: "ses_5", costUsd: 0.09, cacheReadTokens: 200, cacheWriteTokens: 70 });
  recordTurn({ ...turn, sessionId: "ses_6", costUsd: 30, modelKey: undefined });
  recordTurn({ ...turn, modelKey: modelKey + "-other", costUsd: 100, stepCount: 77, durationMs: 60_000 });
  recordTurn({ ...turn, modelKey: modelKey.replace("us.", "global."), costUsd: 200 });
  recordTurn({ ...turn, channelId: "C7", costUsd: 300 });
  recordTurn({ ...turn, userId: "U6", modelKey: undefined, costUsd: 400 });
  const report = handleStatsCommand("stats --quality --model " + modelKey + " --user <@U5>", "C6")!;
  assert.ok(report.includes(modelKey));
  assert.match(report, /Excluded 1 turn without a single recorded model/);
  assert.match(report, /3 turns/);
  assert.match(report, /\$0\.1700 estimated/);
  assert.match(report, /Harness\* +1\/2 succeeded · \$0\.0800 reported · \$0\.0800 per successful turn/);
  assert.match(report, /Harness · 6 steps · 6 tool calls · cache 320 read \/ 80 write/);
  assert.match(report, /OpenCode · 3 steps · 3 tool calls · cache 200 read \/ 70 write/);
  assert.doesNotMatch(report, /77|search|harness_5|U6|Unknown/);
  const absent = handleStatsCommand("stats --model other/opus --user U5", "C6")!;
  assert.match(absent, /Excluded 1 turn[\s\S]*No matching turns/);
  assert.doesNotMatch(absent, /\$/);
  for (const filter of ["--model", "--model opus", "--model a/b --model a/c", "--model a/<@U5>", "--model a/%"]) {
    assert.match(handleStatsCommand("stats " + filter, "C6")!, /^Use one exact model ID/);
  }
});

test("partial costs count toward spend without implying a price per success", () => {
  const modelKey = "amazon-bedrock/us.anthropic.claude-opus-5-5";
  const turn = { userId: "U", channelId: "Cpartial", activity: "qa", modelKey, outcome: "success",
    costUsd: 0.04, incompleteUsage: true } as const;
  recordTurn({ ...turn, sessionId: "ses_partial" });
  recordTurn({ ...turn, sessionId: "harness_partial", cachePolicy: "5m" });
  recordTurn({ ...turn, sessionId: "harness_full", cachePolicy: "5m", incompleteUsage: false, costUsd: 0.06 });
  const report = (flag: string) => handleStatsCommand("stats " + flag + " --model " + modelKey, "Cpartial")!;
  const cost = report("--cost");
  assert.match(cost, /\$0\.1400 reported · 1\/3 fully priced · 2 partial estimates/);
  assert.match(cost, /Q&A.*\$0\.0400 reported · 0\/1 fully priced · 1 partial estimate/);
  const quality = report("--quality");
  assert.match(quality, /\$0\.1400 estimated · 2 partial estimates/);
  assert.match(quality, /Harness\*.*\$0\.1000 reported · 1\/2 fully priced/);
  assert.match(quality, /OpenCode\*.*\$0\.0400 reported · 0\/1 fully priced/);
  assert.match(quality, /\*5m\*.*1\/2 fully priced · 1 partial estimate/);
  assert.doesNotMatch(quality, /per successful turn/);
});

test("the Opus report splits cache durations once, keeps failures and rejects incomplete pricing", () => {
  const modelKey = "amazon-bedrock/us.anthropic.claude-opus-5-5";
  const base = { userId: "U1", channelId: "C8", outcome: "success", sessionId: "harness_demo",
    modelKey, cacheReadTokens: 40, cacheWriteTokens: 300, costUsd: 0.02 } as const;
  recordTurn({ ...base, cachePolicy: "mixed", cacheWrite1hTokens: 120 });
  recordTurn({ ...base, cachePolicy: "mixed", cacheWrite1hTokens: 200, outcome: "interrupted" });
  recordTurn({ ...base, cachePolicy: "1h", cacheWrite1hTokens: null });
  recordTurn({ ...base, cachePolicy: "5m", cacheWrite1hTokens: 0 });
  recordTurn({ ...base, modelKey: "other/opus", cachePolicy: "mixed", cacheWrite1hTokens: 250 });
  recordTurn({ ...base, channelId: "C9", cachePolicy: "mixed", cacheWrite1hTokens: 250 });
  const s = getStatsSummary({ sinceTs: 0, channelId: "C8", modelKey });
  assert.equal(s.totals.cacheWriteTokens, 1200);
  assert.equal(s.totals.unpricedTurns, 1);
  assert.equal(s.totals.costUsd, 0.06);
  const report = handleStatsCommand("stats --model " + modelKey, "C8")!;
  assert.match(report, /\*mixed\* +1\/2 succeeded · 80 read · 280 written for 5m · 320 for 1h · \$0.0400 per successful turn/);
  assert.match(report, /\*1h\* .*300 writes with unknown duration · 0\/1 priced/);
  assert.match(report, /\*5m\* +1\/1 succeeded · 40 read · 300 written for 5m · 0 for 1h/);
  assert.doesNotMatch(handleStatsCommand("stats --quality", "C8")!, /by recorded cache policy/);
});
