import assert from "node:assert/strict";
import test from "node:test";
import type { Event, OpencodeClient } from "@opencode-ai/sdk";
import { streamAnswer, streamMetrics } from "./opencode-stream.js";

const sessionId = "ses_fixture";
const model = "us.anthropic.claude-opus-5-5";
const modelKey = "amazon-bedrock/" + model;
function assistant(modelID: string, sessionID = sessionId) {
  return { type: "message.updated", properties: { info: {
    id: "answer", role: "assistant", sessionID, providerID: "amazon-bedrock", modelID,
  } } };
}
function part(type: string, id: string, data: object = {}) {
  return { type: "message.part.updated", properties: { part: { sessionID: sessionId, id, type, ...data } } };
}
async function replay(events: object[], stop = false, waitForIdle = false) {
  const controller = new AbortController();
  async function* stream() {
    yield* events as Event[];
    if (stop) controller.abort();
  }
  return streamAnswer({ sessionId, sseClient: {} as OpencodeClient, stream: stream(), abortSignal: controller.signal, waitForIdle });
}

test("context generation waits for its own idle event and keeps usage after a stop and compaction", async () => {
  const idle = { type: "session.idle", properties: { sessionID: sessionId } };
  const events = [assistant(model), part("step-start", "a"),
    part("step-finish", "b", { reason: "stop", cost: 0.05 }), part("compaction", "c"),
    { type: "session.idle", properties: { sessionID: "other" } },
    part("step-start", "d"), part("step-finish", "e", { reason: "stop", cost: 0.03 })];
  const interrupted = await replay(events, false, true);
  assert.equal(interrupted.diag.sessionIdleReceived, false);
  const complete = await replay([...events, idle], false, true);
  assert.equal(complete.diag.sessionIdleReceived, true);
  assert.equal(complete.diag.sessionError, false);
  assert.equal(streamMetrics(complete).costUsd, 0.08);
  const error = { type: "session.error", properties: { sessionID: sessionId } };
  assert.equal((await replay([...events, error, idle], false, true)).diag.sessionError, true);
});

test("stream accounting isolates the session and counts repeated step and tool updates once, including on Stop", async () => {
  const start = part("step-start", "p1");
  const tool = { callID: "abc", tool: "grep", state: { status: "running" } };
  const running = part("tool", "p2", tool);
  const complete = part("tool", "p2", { ...tool, state: { status: "completed" } });
  const finish = part("step-finish", "p3", { reason: "tool-calls", cost: 0.08,
    tokens: { input: 100, output: 30, cache: { write: 20, read: 90 } } });
  const stream = await replay([assistant("other", "ses_other"), assistant(model), start, start, running, running,
    complete, complete, finish, finish, assistant(model)], true);
  assert.equal(stream.diag.abortReceived, true);
  const usage = streamMetrics(stream);
  assert.equal(usage.modelKey, modelKey);
  assert.equal(usage.stepCount, 1);
  assert.equal(usage.costUsd, 0.08);
  assert.equal(usage.inputTokens, 100);
  assert.equal(usage.cacheReadTokens, 90);
  assert.deepEqual(usage.toolsUsed, [{ name: "grep", calls: 1 }]);
});

test("timeout recovery adds measured usage and leaves mixed or missing models unattributed", async () => {
  const events = [assistant(model), part("step-start", "begin"),
    part("tool", "call", { callID: "id", tool: "grep", state: { status: "completed" } }),
    part("step-finish", "end", { reason: "stop", cost: 0.04, tokens: { input: 15, output: 40 } })];
  const initial = await replay(events);
  const recovery = await replay(events);
  const usage = streamMetrics(initial, recovery);
  assert.equal(usage.modelKey, modelKey);
  assert.equal(usage.costUsd, 0.08);
  assert.equal(usage.outputTokens, 80);
  assert.equal(usage.stepCount, 2);
  assert.equal(usage.incompleteUsage, false);
  assert.deepEqual(usage.toolsUsed, [{ name: "grep", calls: 2 }]);
  assert.equal(streamMetrics(initial, await replay([assistant("other")])).modelKey, undefined);
  assert.equal((await replay([assistant(model), assistant("other")])).modelKey, undefined);
  assert.equal((await replay([])).modelKey, undefined);
});

test("an unpriced or interrupted OpenCode step keeps the known portion of the cost", async () => {
  const measured = await replay([assistant(model), part("step-start", "a"),
    part("step-finish", "b", { reason: "stop", cost: 0.07 })]);
  for (const end of [[], [part("step-finish", "d", { reason: "stop" })],
    [part("step-finish", "d", { reason: "stop", cost: 0 })]]) {
    const partial = await replay([assistant(model), part("step-start", "c"), ...end]);
    for (const metrics of [streamMetrics(measured, partial), streamMetrics(partial, measured)]) {
      assert.equal(metrics.costUsd, 0.07);
      assert.equal(metrics.incompleteUsage, true);
    }
  }
});
