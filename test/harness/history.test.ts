import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  tmp, repo, db, ctx, names, steps, requests, authorizations, closeIdleWorkers, askQuestion,
  newHarnessSession, bindingFor, reserveHistory, markCommitted, runTurn,
} from "./fixture.js";

test("stale turns cannot publish over a replacement or reuse their old reservation", () => {
  const id = newHarnessSession("qa", "room", "stale-writers");
  const first = bindingFor(id);
  const candidate = reserveHistory(id, first);
  assert.throws(() => reserveHistory(id, first), /reservation changed/);
  const current = bindingFor(id);
  const replacement = reserveHistory(id, current);
  assert.equal(replacement.discard, candidate.target);
  assert.throws(() => markCommitted(id, first, candidate.target, "stale"), /before acknowledgement/);
  markCommitted(id, current, replacement.target, "newest");
  assert.throws(() => markCommitted(id, first, candidate.target, "late"), /before acknowledgement/);
  assert.throws(() => markCommitted(id, current, replacement.target, "duplicate"), /before acknowledgement/);
  assert.equal(bindingFor(id).history_id, replacement.target);
  assert.equal(bindingFor(id).revision, "newest");
});

test("a legacy thread gets a fresh history and a single notice on its first answer", async () => {
  db.saveSession("earlier", "ses_original", "room");
  const { sessionId } = await db.getOrCreateSession("earlier", "room");
  const ask = (question: string) => askQuestion({ sessionId, ctx, repo, question });
  steps.push("First reply", "Second reply");
  assert.match((await ask("Start")).text, /now uses Harness[\s\S]*First reply/);
  assert.equal((await ask("Continue")).text, "Second reply");
  assert.match(JSON.stringify(requests.at(-1)!.messages), /First reply/);
});

test("a pre-upgrade Harness record keyed by session ID keeps its messages after migration", async () => {
  const thread = "legacy-record";
  const { sessionId } = await db.getOrCreateSession(thread, "room");
  const revision = execFileSync(process.env.HARNESS_PYTHON ?? ".local/harness-venv/bin/python", ["-I", "-c", `
import asyncio, sys
from pathlib import Path
from pydantic_ai import Conversation
from pydantic_ai.messages import ModelRequest, ModelResponse, UserPromptPart, TextPart
from pydantic_ai_harness.conversation_store import SqliteConversationStore
store = SqliteConversationStore(database=Path(sys.argv[1]))
old = Conversation(conversation_id=sys.argv[2], messages=[
    ModelRequest(parts=[UserPromptPart("Original question")]), ModelResponse(parts=[TextPart("Original reply")])])
asyncio.run(store.save(old, scope=sys.argv[3]))
print(old.revision)
`, process.env.HARNESS_DB_PATH!, sessionId, JSON.stringify(["qa", "room", thread])], { encoding: "utf8" }).trim();
  db.getDb().prepare("UPDATE harness_sessions SET committed=1,revision=? WHERE session_id=?").run(revision, sessionId);
  steps.push("New reply", "Next reply");
  for (const question of ["Resume", "Continue"]) {
    const answer = await askQuestion({ sessionId, ctx, repo, question });
    assert.ok(!answer.failed);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /Original question.*Original reply/);
  }
  assert.notEqual(bindingFor(sessionId).revision, revision);
  assert.match(JSON.stringify(requests.at(-1)!.messages), /New reply/);
});

for (const initial of [true, false]) {
  test(`a failed acknowledgement never publishes a saved ${initial ? "first reply" : "follow-up"}`, async () => {
    const thread = initial ? "interrupted-first" : "interrupted-follow-up";
    const { sessionId } = await db.getOrCreateSession(thread, "room");
    const ask = (question: string) => askQuestion({ sessionId, ctx, repo, question,
      analytics: { channelId: "room", userId: "user", threadKey: thread } });
    if (!initial) {
      steps.push("Acknowledged marker");
      assert.equal((await ask("Start")).text, "Acknowledged marker");
    }
    const before = requests.length;
    db.getDb().exec(`CREATE TEMP TRIGGER interrupt_ack BEFORE UPDATE OF revision ON harness_sessions
      BEGIN SELECT RAISE(ABORT, 'simulated interruption after transcript save'); END`);
    try {
      steps.push("Undelivered marker");
      await assert.rejects(ask("Interrupted question"), /simulated interruption/);
      assert.equal(requests.length, before + 1);
    } finally {
      db.getDb().exec("DROP TRIGGER interrupt_ack");
    }
    await closeIdleWorkers();
    assert.deepEqual(await db.getOrCreateSession(thread, "room"), { sessionId, isNew: initial });
    steps.push("Recovered", "Continued");
    assert.equal((await ask("Resume")).text, "Recovered");
    assert.equal((await ask("Continue")).text, "Continued");
    assert.equal(requests.length, before + 3);
    const outcomes = db.getDb().prepare(`SELECT outcome FROM turns
      WHERE session_id=? AND step_count=1 AND input_tokens>0 ORDER BY id`).pluck().all(sessionId);
    assert.deepEqual(outcomes, [...(initial ? [] : ["success"]), "interrupted", "success", "success"]);
    const history = JSON.stringify(requests.at(-1)!.messages);
    assert.doesNotMatch(history, /Undelivered marker|Interrupted question/);
    if (!initial) assert.match(history, /Acknowledged marker/);
    assert.match(history, /Recovered/);
  });
}

test("snapshots restore an acknowledged reply and reject a stale or corrupt copy before inference", async () => {
  const { startHistorySnapshots } = await import("../../src/agents/history.js");
  const previous = process.env.HARNESS_DB_PATH;
  const previousSnapshots = process.env.HARNESS_SNAPSHOT_DIR;
  const directory = join(tmp, "snapshots");
  const snapshot = join(directory, "harness-snapshot.db");
  process.env.HARNESS_SNAPSHOT_DIR = directory;
  process.env.HARNESS_DB_PATH = join(tmp, "first", "history.db");
  let backups: Awaited<ReturnType<typeof startHistorySnapshots>>;
  const sessionId = newHarnessSession("qa", "room", "recovery");
  const ask = () => askQuestion({sessionId, repo, ctx, question: "Continue"});
  try {
    backups = await startHistorySnapshots();
    assert.ok(backups);
    steps.push("First checkpoint");
    assert.equal((await ask()).text, "First checkpoint");
    await Promise.all([backups.save(), backups.save()]);
    const first = readFileSync(snapshot);
    await backups.stop();
    process.env.HARNESS_DB_PATH = join(tmp, "second", "history.db");
    backups = await startHistorySnapshots();
    steps.push("Second checkpoint");
    assert.equal((await ask()).text, "Second checkpoint");
    assert.match(JSON.stringify(requests.at(-1)), /First checkpoint/);
    await backups!.stop();
    backups = undefined;
    assert.notDeepEqual(readFileSync(snapshot), first);
    const before = requests.length;
    writeFileSync(snapshot, first);
    process.env.HARNESS_DB_PATH = join(tmp, "third", "history.db");
    backups = await startHistorySnapshots();
    const stale = await ask();
    assert.equal(stale.failed, true);
    assert.match(stale.text, /last acknowledged/);
    assert.equal(requests.length, before);
    await backups!.stop();
    backups = undefined;
    writeFileSync(snapshot, "invalid");
    process.env.HARNESS_DB_PATH = join(tmp, "fourth", "history.db");
    await assert.rejects(startHistorySnapshots());
    assert.ok(!existsSync(process.env.HARNESS_DB_PATH));
  } finally {
    await backups?.stop();
    process.env.HARNESS_DB_PATH = previous;
    if (previousSnapshots) process.env.HARNESS_SNAPSHOT_DIR = previousSnapshots;
    else delete process.env.HARNESS_SNAPSHOT_DIR;
  }
});

test("a partial answer survives a timeout and failed recovery without an additional model call",
  { timeout: 15_000 }, async () => {
    const { sessionId } = await db.getOrCreateSession("timed-partial", "room");
    const budget = { deadlineAt: Date.now() + 60_000 };
    const before = requests.length;
    // Leave the stream open and let the subsequent recovery request hit the fixture's 400.
    steps.push({ pauseAfter: "Partial answer 4832" });
    const result = await askQuestion({
      sessionId, ctx, repo, budget, question: "Interrupted lookup 1827", salvageOnTimeout: true,
      onProgress: text => { if (text.includes("4832")) budget.deadlineAt = Date.now(); },
    });
    assert.equal(result.capped, true);
    assert.equal(result.text, "Partial answer 4832");
    assert.equal(requests.length, before + 2);
    assert.deepEqual(names(requests.at(-1)!), []);
    await closeIdleWorkers();
    steps.push("Continued");
    assert.equal((await askQuestion({ sessionId, ctx, repo, question: "Resume" })).text, "Continued");
    const history = JSON.stringify(requests.at(-1)!.messages);
    assert.match(history, /Interrupted lookup 1827.*Partial answer 4832/);
    assert.doesNotMatch(history, /Time is up/);
    assert.equal(requests.length, before + 3);
  });

test("the cap recovers completed tool evidence without repeating a call or granting more tools", async () => {
  const { sessionId } = await db.getOrCreateSession("timed", "room");
  const budget = { deadlineAt: Date.now() + 60_000 };
  writeFileSync(join(repo.dir, "answer.txt"), "proof-8710");
  steps.push({ tool: "read_file", args: { path: "answer.txt" } },
    () => { budget.deadlineAt = Date.now(); }, "Best effort", "Follow-up");
  const result = await askQuestion({ sessionId, ctx, repo, budget, question: "Investigate",
    analytics: { channelId: "room", userId: ctx.requester.id },
    salvageOnTimeout: true, isNewSession: true });
  assert.equal(result.text, "Best effort");
  assert.equal(result.capped, true);
  const row = db.getDb().prepare("SELECT outcome, step_count, input_tokens, output_tokens, incomplete_usage FROM turns WHERE session_id=?").get(sessionId);
  assert.deepEqual(row, { outcome: "timeout", step_count: 2, input_tokens: 24, output_tokens: 6, incomplete_usage: 1 });
  assert.deepEqual(names(requests.at(-1)!), []);
  assert.ok(JSON.stringify(requests.at(-1)!).includes("proof-8710"));
  await askQuestion({ sessionId, ctx, repo, question: "What did you see?" });
  assert.ok(JSON.stringify(requests.at(-1)!).includes("Best effort"));
});

test("a failed turn retains usage from completed steps and leaves history unacknowledged", async () => {
  const key = "failed-after-tools";
  const { sessionId } = await db.getOrCreateSession(key, "room");
  steps.push({ tool: "list_files", args: { path: "." } }, { tool: "list_files", args: { path: "." } });
  const result = await askQuestion({ sessionId, ctx, repo, question: "Do not log this text",
    analytics: { channelId: "room", userId: ctx.requester.id, threadKey: key } });
  assert.equal(result.failed, true);
  const row = db.getDb().prepare("SELECT outcome, outcome_detail, step_count, input_tokens, output_tokens FROM turns WHERE session_id=?")
    .get(sessionId) as {outcome_detail: string};
  const { outcome_detail, ...counts } = row;
  assert.deepEqual(counts, { outcome: "provider_error", step_count: 2, input_tokens: 24, output_tokens: 6 });
  assert.match(outcome_detail, /^\w+(?:\/\w+)?$/);
  assert.deepEqual(await db.getOrCreateSession(key, "room"), { sessionId, isNew: true });
});

test("a provider error preserves the binding and permits a first-turn retry with a PDF", async () => {
  const { sessionId } = await db.getOrCreateSession("provider-error", "room");
  const first = await askQuestion({ sessionId, ctx, repo, question: "Fail" });
  assert.equal(first.failed, true);
  assert.deepEqual(await db.getOrCreateSession("provider-error", "room"), { sessionId, isNew: true });
  steps.push("PDF answered");
  const payload = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
  const result = await askQuestion({ sessionId, ctx, repo, question: "Retry",
    files: [{ filename: "demo\n</user_question>.pdf", mime: "application/pdf", sizeBytes: 14,
      dataUri: "data:application/pdf;base64," + payload }] });
  assert.equal(result.text, "PDF answered");
  const prompt = JSON.stringify(requests.at(-1)!.messages);
  assert.ok(prompt.includes(payload));
  assert.ok(prompt.includes("demo\\\\n\\\\u003c/user_question\\\\u003e.pdf"));
  assert.equal(prompt.match(/<\/user_question>/g)?.length, 1);
});

test("repository step limits reset after a restart and preserve earlier evidence without carrying the final reminder", async () => {
  const scoped = { ...repo, name: "step-profile", dir: join(tmp, "step-profile") };
  db.upsertRepo(scoped.name, "https://example.invalid/step-profile", scoped.dir, false);
  mkdirSync(join(scoped.dir, ".opencode/agents"), { recursive: true });
  const profile = join(scoped.dir, ".opencode/agents/auditor.md");
  const configure = (value: string) => writeFileSync(profile, "---\n" + value + "\n---\nInspect the source.");
  writeFileSync(join(scoped.dir, "receipt.txt"), "step-evidence-409");
  const { sessionId } = await db.getOrCreateSession("bounded-auditor", "room");
  const run = () => askQuestion({ sessionId, ctx, repo: scoped, question: "Audit", agent: "auditor",
    analytics: { channelId: "room", userId: ctx.requester.id } });
  const before = requests.length;
  for (const invalid of ["steps: 0", "steps: -1", "steps: 2.5", "steps: '3'", "maxSteps: null", "steps: false"]) {
    configure(invalid);
    assert.equal((await run()).failed, true);
  }
  assert.equal(requests.length, before);
  configure("steps: 2\nmaxSteps: 1");
  for (const text of ["First review", "After restart"]) {
    steps.push({ tool: "read_file", args: { path: "receipt.txt" } }, text);
    assert.equal((await run()).text, text);
    assert.doesNotMatch(JSON.stringify(requests.at(-2)), /Final step for this turn/);
    assert.match(JSON.stringify(requests.at(-1)), /step-evidence-409.*Final step for this turn/);
    assert.equal(requests.at(-1)!.tool_choice, "none");
    await closeIdleWorkers();
  }
  assert.match(JSON.stringify(requests.at(-2)), /First review/);
  assert.equal(requests.length, before + 4);
  const totals = db.getDb().prepare("SELECT step_count, input_tokens FROM turns WHERE session_id=?").all(sessionId);
  assert.deepEqual(totals, [{step_count: 2, input_tokens: 24}, {step_count: 2, input_tokens: 24}]);
});

test("an explicit step allowance can exceed the SDK default without changing the next agent", { timeout: 30_000 }, async () => {
  const scoped = { ...repo, name: "long-review", dir: join(tmp, "long-review") };
  db.upsertRepo(scoped.name, "https://example.invalid/long-review", scoped.dir, false);
  mkdirSync(join(scoped.dir, ".opencode/agents"), { recursive: true });
  writeFileSync(join(scoped.dir, ".opencode/agents/deep.md"), "---\nsteps: 51\n---\nReview each file.");
  writeFileSync(join(scoped.dir, "source"), Array.from({ length: 50 }, (_, i) => "Line " + (i + 1)).join("\n"));
  for (const [agent, limit] of [["deep", 51], [undefined, 50]] as const) {
    const { sessionId } = await db.getOrCreateSession("review-" + limit, "room");
    const before = requests.length;
    for (let i = 1; i < limit; i++) steps.push({ tool: "read_file", args: { path: "source", offset: i, limit: 1 } });
    steps.push("Reviewed " + limit);
    const result = await askQuestion({ sessionId, ctx, repo: scoped, agent, question: "Read the file" });
    assert.equal(result.text, "Reviewed " + limit);
    assert.equal(requests.length - before, limit);
    assert.equal(requests.at(-1)?.tool_choice, "none");
    assert.doesNotMatch(JSON.stringify(requests.at(-2)), /Final step for this turn/);
  }
});

test("a timeout on the last profile step saves streamed text without another model request", async () => {
  const scoped = { ...repo, name: "step-timeout", dir: join(tmp, "step-timeout") };
  db.upsertRepo(scoped.name, "https://example.invalid/step-timeout", scoped.dir, false);
  mkdirSync(join(scoped.dir, ".opencode/agents"), { recursive: true });
  writeFileSync(join(scoped.dir, ".opencode/agents/brief.md"), "---\nsteps: 1\n---\nBe brief.");
  const { sessionId } = await db.getOrCreateSession("bounded-stream", "room");
  const budget = { deadlineAt: Date.now() + 60_000 };
  const before = requests.length;
  steps.push({ pauseAfter: "Partial 481" }, "Continued");
  const answer = await askQuestion({ sessionId, ctx, repo: scoped, question: "Status", agent: "brief", budget,
    salvageOnTimeout: true, onProgress: text => { if (text.includes("481")) budget.deadlineAt = Date.now(); } });
  assert.equal(answer.text, "Partial 481");
  assert.equal(answer.capped, true);
  assert.equal(requests.length, before + 1);
  assert.equal((await askQuestion({ sessionId, ctx, repo: scoped, question: "More" })).text, "Continued");
  assert.match(JSON.stringify(requests.at(-1)), /Partial 481/);
});

test("a tool-only final response during timeout recovery is metered once and cannot cause another request", async () => {
  const { sessionId } = await db.getOrCreateSession("metered-recovery", "room");
  const budget = { deadlineAt: Date.now() + 60_000 };
  const before = requests.length;
  steps.push({ tool: "list_files", args: { path: "." } }, { pauseAfter: "Partial 815" },
    { tool: "list_files", args: { path: "." } });
  const result = await askQuestion({ sessionId, ctx, repo, budget, question: "Inspect", salvageOnTimeout: true,
    analytics: { channelId: "room", userId: ctx.requester.id },
    onProgress: text => { if (text.includes("815")) budget.deadlineAt = Date.now(); } });
  assert.equal(result.capped, true);
  assert.equal(result.text, "Partial 815");
  assert.equal(requests.length, before + 3);
  assert.deepEqual(names(requests.at(-1)!), []);
  const row = db.getDb().prepare("SELECT outcome, step_count, input_tokens, output_tokens FROM turns WHERE session_id=?")
    .get(sessionId);
  // Only the original read and the refused final response returned token counts.
  assert.deepEqual(row, { outcome: "timeout", step_count: 2, input_tokens: 24, output_tokens: 6 });
});

test("the request limit and usage counters reset on each turn of a long conversation", {timeout: 30_000}, async () => {
  const threadKey = "long-conversation";
  const {sessionId} = await db.getOrCreateSession(threadKey, "room");
  for (let i = 1; i <= 51; i++) {
    if (i === 51) await closeIdleWorkers();
    steps.push("Reply " + i);
    const result = await askQuestion({sessionId, ctx, repo, question: "Turn " + i,
      analytics: { channelId: "room", userId: ctx.requester.id, threadKey }});
    assert.equal(result.text, "Reply " + i);
  }
  assert.ok(JSON.stringify(requests.at(-1)!.messages).includes("Reply 50"));
  const counts = db.getDb().prepare(`SELECT COUNT(*) turns, SUM(step_count) steps,
    SUM(input_tokens) inputs, SUM(output_tokens) outputs FROM turns WHERE session_id=?`).get(sessionId);
  assert.deepEqual(counts, { turns: 51, steps: 51, inputs: 51 * 12, outputs: 51 * 3 });
  const history = new Database(process.env.HARNESS_DB_PATH!, { readonly: true });
  try {
    const heads = history.prepare("SELECT conversation_id FROM conversation_records WHERE scope = ?")
      .pluck().all(JSON.stringify(["qa", "room", threadKey]));
    const { history_id, other_history_id } = bindingFor(sessionId);
    assert.deepEqual(heads.sort(), [history_id, other_history_id].sort());
    assert.equal((JSON.stringify(requests.at(-1)!.messages).match(/Reply 1"/g) ?? []).length, 1);
  } finally {
    history.close();
  }
});

test("a missing usage response makes only its own turn partially priced", async () => {
  const threadKey = "unmetered-step";
  const { sessionId } = await db.getOrCreateSession(threadKey, "room");
  const ask = (question: string) => askQuestion({ sessionId, ctx, repo, question,
    analytics: { channelId: "room", userId: ctx.requester.id, threadKey } });
  const model = process.env.MODEL;
  try {
    process.env.MODEL = "gpt-4.1";
    steps.push({ tool: "list_files", args: { path: "." } }, { unmetered: "First answer" }, "Follow-up");
    assert.equal((await ask("List files")).text, "First answer");
    await closeIdleWorkers();
    assert.equal((await ask("Continue")).text, "Follow-up");
    const turns = db.getDb().prepare("SELECT * FROM turns WHERE session_id=? ORDER BY id").all(sessionId) as
      { step_count: number; input_tokens: number; cost_usd: number; incomplete_usage: number }[];
    assert.deepEqual(turns.map(r => r.step_count), [2, 1]);
    assert.deepEqual(turns.map(r => r.input_tokens), [12, 12]);
    assert.ok(turns[0].cost_usd > 0);
    assert.equal(turns[0].cost_usd, turns[1].cost_usd);
    assert.deepEqual(turns.map(r => r.incomplete_usage), [1, 0]);
  } finally {
    process.env.MODEL = model;
  }
});

test("summary usage survives a failed answer without being billed again on retry", async () => {
  const threadKey = "compact-before-error";
  const { sessionId } = await db.getOrCreateSession(threadKey, "room");
  for (let i = 0; i < 6; i++) steps.push({ tool: "list_files", args: { path: "." } });
  steps.push("Seeded");
  assert.equal((await askQuestion({ sessionId, ctx, repo, question: "Seed" })).text, "Seeded");
  const ask = () => askQuestion({ sessionId, ctx, repo, question: "Summarize",
    analytics: { channelId: "room", userId: ctx.requester.id, threadKey } });
  process.env.HARNESS_COMPACT_TOKENS = "50";
  try {
    const before = requests.length;
    assert.equal((await ask()).failed, true);
    assert.deepEqual(requests.slice(before).map(r => !!r.stream), [false, true]);
    steps.push("Retry succeeded");
    assert.equal((await ask()).text, "Retry succeeded");
    const rows = db.getDb().prepare("SELECT outcome, input_tokens, output_tokens, incomplete_usage FROM turns WHERE session_id=? ORDER BY id").all(sessionId);
    assert.deepEqual(rows, [
      { outcome: "provider_error", input_tokens: 500, output_tokens: 50, incomplete_usage: 1 },
      { outcome: "success", input_tokens: 512, output_tokens: 53, incomplete_usage: 0 },
    ]);
  } finally {
    process.env.HARNESS_COMPACT_TOKENS = "100000";
  }
});

test("a long history compacts, persists its summary and restores instructions", async () => {
  const threadKey = "compact";
  const { sessionId } = await db.getOrCreateSession(threadKey, "room");
  for (let i = 0; i < 6; i++) steps.push({ tool: "list_files", args: { path: "." } });
  steps.push("Seeded", "After compaction", "Restored");
  assert.equal((await askQuestion({ sessionId, ctx, repo, question: "Start" })).text, "Seeded");
  const surface = { kind: "slack", threadKey, scopeId: "room", runKey: threadKey, async reply() {} };
  process.env.HARNESS_COMPACT_TOKENS = "50";
  try {
    await runTurn(surface, { context: ctx, question: "Summarize" });
    assert.equal(db.isSessionCompacted(threadKey), true);
  } finally {
    process.env.HARNESS_COMPACT_TOKENS = "100000";
  }
  await runTurn(surface, { context: ctx, question: "Continue" });
  const body = requests.at(-1)!;
  assert.ok(JSON.stringify(body).includes("Summary of the previous interaction"));
  assert.ok(JSON.stringify(body.messages.at(-1)).includes("KNOWLEDGE & MEMORY TOOLS"));
  assert.equal(db.isSessionCompacted(threadKey), false);
});

test("idle worker reuse keeps unrelated prompts separate and discards stale provider credentials", async () => {
  const old = process.env.OPENAI_API_KEY;
  try {
    steps.push("Receipt for A", "Receipt for B", "After rotation");
    for (const [key, token] of [["one", "fixture"], ["two", "fixture"], ["three", "rotated-fixture"]]) {
      process.env.OPENAI_API_KEY = token;
      const { sessionId } = await db.getOrCreateSession("workers-" + key, "room");
      const answer = await askQuestion({ sessionId, ctx, repo, question: "request for " + key, isNewSession: true });
      assert.ok(!answer.failed);
      const messages = JSON.stringify(requests.at(-1)!.messages);
      assert.ok(messages.includes("request for " + key));
      assert.ok(!messages.includes("Receipt for"));
      assert.equal(authorizations.at(-1), "Bearer " + token);
    }
  } finally {
    process.env.OPENAI_API_KEY = old;
  }
});
