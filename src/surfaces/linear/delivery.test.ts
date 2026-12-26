import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { LinearApi, LinearIdentity } from "../../surfaces/linear/client.js";
import type { LinearAgentDeps } from "../../surfaces/linear/agent.js";

process.env.SESSIONS_DB_PATH = ":memory:";
const { getDb, getSessionId, saveSession } = await import("../../sessions.js");
const { LinearAgent } = await import("../../surfaces/linear/agent.js");
const { LinearInbox } = await import("../../surfaces/linear/delivery.js");
const me = { organizationId: "org", appUserId: "bot", organizationName: "fixture" };
const event = { ...me, type: "AgentSessionEvent", action: "created", agentSession: { id: "one" },
  promptContext: "private question" };
const prompt = (id: string, signal?: string) => ({ ...event, action: "prompted",
  agentActivity: { id, signal, content: { body: id } } });
const store = new LinearInbox(me);
const db = getDb();
assert.ok(db.memory);
beforeEach(() => {
  db.exec("DELETE FROM harness_linear_events; DELETE FROM sessions; DELETE FROM harness_sessions");
  process.env.CONFIG_ENCRYPTION_KEY = "cf".repeat(32);
  process.env.AGENT_RUNTIME = "harness";
  process.env.HARNESS_SCOPES = process.env.HARNESS_QA_SCOPES = "";
});

const row = () => db.prepare("SELECT * FROM harness_linear_events ORDER BY rowid LIMIT 1").get() as
  { state: string; activity_id: string; payload: string | null; session_id: string };
const states = () => db.prepare("SELECT state FROM harness_linear_events ORDER BY rowid").pluck().all();

function start(api: LinearApi, options: Partial<LinearAgentDeps> = {}, owner: LinearIdentity = me) {
  const turns: string[] = [];
  const agent = new LinearAgent({
    getIdentity: async () => owner, ready: Promise.resolve(), linear: api, activityRetryDelaysMs: [],
    runTurn: async (surface, request) => {
      const sessionId = getSessionId(surface.threadKey)!;
      surface.begin!(sessionId);
      turns.push(request.question);
      const meta = { sessionId, capped: true, failed: false };
      surface.stageReply!("private answer", meta);
      await surface.reply("private answer", meta);
      return "answered";
    },
    stopThread: () => false,
    ...options,
  });
  agent.resume(owner);
  return { agent, turns };
}

function recorder() {
  const sent: Array<{ id?: string; body: string }> = [];
  const api: LinearApi = {
    async createActivity(_, content, opts) {
      sent.push({ id: opts?.id, body: content.body });
    },
  };
  return { sent, api };
}

test("admission rolls back on a write failure, rejects foreign events and keeps the original runtime", async () => {
  const { api, sent } = recorder();
  const { agent } = start(api);
  assert.equal(agent.admit({ ...event, appUserId: "other" }), false);
  assert.equal(agent.admit({ ...event, organizationId: "foreign" }), false);
  assert.equal(agent.admit({ ...prompt("a"), agentActivity: { content: { body: "no id" } } }), false);
  db.exec(`CREATE TEMP TRIGGER full_disk BEFORE INSERT ON harness_linear_events
    BEGIN SELECT RAISE(ABORT, 'full'); END`);
  try {
    assert.throws(() => agent.admit(event), /full/);
    assert.equal(getSessionId("linear:one"), undefined);
    assert.equal(db.prepare("SELECT count(*) FROM harness_sessions").pluck().get(), 0);
  } finally { db.exec("DROP TRIGGER full_disk"); }
  assert.equal(agent.admit(event), true);
  assert.doesNotMatch(row().payload!, /private question/);
  assert.equal(agent.admit({ ...event, promptContext: "changed" }), false);
  process.env.AGENT_RUNTIME = "opencode";
  const restart = start(api);
  await restart.agent.idle();
  assert.deepEqual(restart.turns, ["private question"]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /time limit[\s\S]+private answer/);
  assert.equal(sent[0].id, row().activity_id);
  assert.equal(row().state, "done");
  assert.equal(row().payload, null);
  saveSession("linear:one", "opencode-replacement", "linear");
  assert.equal(restart.agent.admit(event), false);
});

test("an interrupted tool call stays interrupted and a later queued prompt still runs", async () => {
  const { api, sent } = recorder();
  const { agent } = start(api);
  agent.admit(event);
  const { activity_id, session_id } = row();
  assert.throws(() => store.begin(activity_id, "different"), /no longer queued/);
  store.begin(activity_id, session_id);
  assert.equal(row().payload, null);
  agent.admit(prompt("second"));
  agent.resume(me);
  assert.equal(row().state, "running");
  const next = start(api);
  await next.agent.idle();
  assert.deepEqual(states(), ["interrupted", "done"]);
  assert.deepEqual(next.turns, ["second"]);
  assert.equal(sent.length, 1);
  assert.equal(next.agent.admit(event), false);
});

test("a Stop pending at shutdown drops only the earlier queued prompts, including across another restart", async () => {
  const { api } = recorder();
  const { agent } = start(api);
  agent.admit(event);
  agent.admit(prompt("two"));
  agent.admit(prompt("s", "stop"));
  agent.admit(prompt("later"));
  let stops = 0;
  const next = start(api, { stopThread: () => { stops++; return true; } });
  await next.agent.idle();
  assert.deepEqual(next.turns, ["later"]);
  assert.deepEqual(states(), ["done", "done", "done", "done"]);
  const again = start(api);
  await again.agent.idle();
  assert.equal(again.agent.admit(prompt("s", "stop")), false);
  assert.deepEqual(again.turns, []);
  assert.equal(stops, 1);
});

test("an uncertain reply is held until a lookup succeeds and only a verified absence permits another send", async () => {
  const { api, sent } = recorder();
  const ids: Array<string | undefined> = [];
  const { agent } = start(api);
  agent.admit(event);
  const first = start({ async createActivity(_, __, opts) { ids.push(opts?.id); throw new Error("lost"); } });
  await first.agent.idle();
  assert.equal(row().state, "sending");
  assert.doesNotMatch(row().payload!, /private answer/);
  const held = start({ ...api, hasActivity: async () => { throw new Error("offline"); } });
  await held.agent.idle();
  assert.equal(row().state, "sending");
  assert.equal(sent.length, 0);
  const args: string[][] = [];
  const retry = start({ ...api, hasActivity: async (...values) => { args.push(values); return false; } });
  await retry.agent.idle();
  assert.deepEqual(args, [["one", "bot", row().activity_id]]);
  assert.deepEqual([...held.turns, ...retry.turns], []);
  assert.deepEqual(ids, [row().activity_id]);
  assert.deepEqual(sent.map(x => x.id), ids);
  assert.equal(row().state, "done");
  assert.equal(row().payload, null);
});

test("another app, an incorrect key and a changed session cannot replay queued prompts or publish saved replies", async () => {
  const { api, sent } = recorder();
  const { agent } = start(api);
  agent.admit(event);
  const foreign = start(api, {}, { ...me, appUserId: "foreign" });
  await foreign.agent.idle();
  assert.equal(foreign.agent.admit(prompt("other")), false);
  assert.equal(row().state, "queued");
  process.env.CONFIG_ENCRYPTION_KEY = "ca".repeat(32);
  const wrongKey = start(api);
  await wrongKey.agent.idle();
  assert.deepEqual(wrongKey.turns, []);
  assert.equal(row().state, "queued");
  process.env.CONFIG_ENCRYPTION_KEY = "cf".repeat(32);
  const { activity_id, session_id } = row();
  store.begin(activity_id, session_id);
  store.stage(activity_id, session_id, { type: "response", body: "saved" });
  await start(api, {}, { ...me, organizationId: "other" }).agent.idle();
  saveSession("linear:one", "harness_new", "linear");
  await start(api).agent.idle();
  assert.equal(row().state, "ready");
  assert.deepEqual(sent, []);
});

for (const reboot of [false, true]) {
  test("Stop cancels a staged answer before sending" + (reboot ? " even after a crash" : ""), async () => {
    const { api, sent } = recorder();
    const { agent } = start(api);
    agent.admit(event);
    const { activity_id, session_id } = row();
    store.begin(activity_id, session_id);
    store.stage(activity_id, session_id, { type: "response", body: "cancelled" });
    assert.equal(row().state, "ready");
    const stop = prompt("s", "stop");
    agent.admit(stop);
    if (!reboot) await agent.handle(stop);
    const restarted = start(api);
    await restarted.agent.idle();
    assert.deepEqual(states(), ["done", "done"]);
    assert.equal(row().payload, null);
    assert.deepEqual(restarted.turns, []);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].body, /cancelled/);
  });
}
