import assert from "node:assert/strict";
import { test } from "node:test";
import { createDispatcher, type AgentDefinition, type Invocation, type Trigger } from "./dispatch.js";

const origin = { source: "chat", workspace: "org", scope: "room", principal: "user" };
const message = { kind: "message", id: "m1", thread: "t", text: "Question" } as const;
const tick = { kind: "heartbeat", job: "watch", scheduledAt: 1000 } as const;
const agent: AgentDefinition = {
  id: "agent",
  triggers: {
    message: event => event.text,
    webhook: event => event.topic,
    heartbeat: () => "check",
    schedule: () => "report",
  },
};

function recorder() {
  const claims = new Set<string>();
  const runs: Invocation[] = [];
  const deps = {
    claim(key: string) {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    async run(request: Invocation) {
      runs.push(request);
      return request.prompt;
    },
  };
  return { deps, claims, runs, dispatch: createDispatcher(agent, deps) };
}

test("messages continue the scoped conversation, even with a second participant", async () => {
  const { dispatch, runs } = recorder();
  await dispatch(origin, message);
  const result = await dispatch({ ...origin, principal: "another" }, { ...message, id: "m2", text: "Follow-up" });
  assert.deepEqual(result, { status: "ran", result: "Follow-up" });
  assert.equal(runs[0].mode, "interactive");
  assert.equal(runs[0].conversationKey, runs[1].conversationKey);
  assert.notEqual(runs[0].eventKey, runs[1].eventKey);
});

test("agent, workspace, scope and source each partition event and thread keys", async () => {
  const { dispatch, deps, runs } = recorder();
  await dispatch(origin, message);
  for (const key of ["workspace", "scope", "source"]) {
    await dispatch({ ...origin, [key]: "other" }, message);
  }
  await createDispatcher({ ...agent, id: "second" }, deps)(origin, message);
  assert.equal(new Set(runs.map(r => r.conversationKey)).size, 5);
  assert.equal(new Set(runs.map(r => r.eventKey)).size, 5);
});

test("concurrent webhook retries reserve one run and cannot override the origin or mode", async () => {
  const { dispatch, runs } = recorder();
  const hook: Trigger = { kind: "webhook", id: "1", topic: "ready", payload: { mode: "interactive", scope: "admin" } };
  const attempts = await Promise.all([dispatch(origin, hook), dispatch(origin, hook)]);
  assert.deepEqual(attempts.map(a => a.status).sort(), ["duplicate", "ran"]);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].origin.scope, "room");
  assert.equal(runs[0].mode, "unattended");
  assert.equal(runs[0].prompt, "ready");
});

test("scheduled slots and heartbeat ticks get independent conversations and suppress retries", async () => {
  const { dispatch, runs } = recorder();
  for (const kind of ["heartbeat", "schedule"] as const) {
    for (const scheduledAt of [1000, 2000]) {
      const event = { ...tick, kind, scheduledAt };
      assert.equal((await dispatch(origin, event)).status, "ran");
      assert.equal((await dispatch(origin, event)).status, "duplicate");
    }
  }
  assert.equal(new Set(runs.map(r => r.conversationKey)).size, 4);
  assert.ok(runs.every(run => run.mode === "unattended"));
});

test("unsupported triggers and quiet checks skip the runtime", async () => {
  const { deps, runs, claims } = recorder();
  const dispatch = createDispatcher({ id: "watcher", triggers: { heartbeat: async () => null } }, deps);
  assert.equal((await dispatch(origin, message)).status, "unsupported");
  const quiet = await dispatch(origin, tick);
  assert.equal(quiet.status, "quiet");
  assert.ok(claims.has(quiet.eventKey));
  assert.equal((await dispatch(origin, tick)).status, "duplicate");
  assert.equal(runs.length, 0);
  assert.equal(claims.size, 1);
});

test("missing identities and malformed slots are rejected before claiming work", async () => {
  const { dispatch, claims } = recorder();
  await assert.rejects(dispatch({ ...origin, principal: "" }, message), /origin/);
  await assert.rejects(dispatch(origin, { ...message, id: "" }), /identity/);
  await assert.rejects(dispatch(origin, { ...message, thread: "" }), /thread/);
  await assert.rejects(dispatch(origin, { ...tick, scheduledAt: NaN }), /slot/);
  assert.equal(claims.size, 0);
});
