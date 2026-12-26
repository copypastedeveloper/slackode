import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { WebClient } from "@slack/web-api";

process.env.SESSIONS_DB_PATH = ":memory:";
const db = await import("../sessions.js");
const {
  slackThreadKey, matchesSlackControl, slackIdentity, migrateSlackThreads, UnresolvedSlackThread,
} = await import("./slack-threads.js");
const { newHarnessSession, bindingFor } = await import("../agents/runtime.js");
assert.equal(db.getDb().name, ":memory:");
after(() => db.closeDb());

const identity = { teamId: "T1", botUserId: "U1" };
const key = (threadTs: string, channel = "C1") => slackThreadKey({ ...identity, channel, threadTs });
const client = { auth: { async test() { return { ok: true, team_id: "T1", user_id: "U1" }; } } } as unknown as WebClient;

test("Slack controls reject mismatched identities, channels and malformed keys", () => {
  const run = key("100.1");
  assert.ok(matchesSlackControl(run, "C1", identity));
  assert.ok(!matchesSlackControl(run, "C2", identity));
  assert.ok(!matchesSlackControl(run, undefined, identity));
  assert.ok(!matchesSlackControl(run, "C1", { ...identity, teamId: "T2" }));
  assert.ok(!matchesSlackControl(run, "C1", { ...identity, botUserId: "U2" }));
  for (const bad of ["100.1", "linear:100.1", "slack:", "slack:null", 'slack:["T1","U1","C1"]', run + " "]) {
    assert.ok(!matchesSlackControl(bad, "C1", identity));
  }
});

test("incomplete Slack context must agree with the authenticated installation", async () => {
  const offline = { auth: { async test() { throw new Error("offline"); } } } as unknown as WebClient;
  assert.deepEqual(await slackIdentity(offline, "T1", "U1"), identity);
  assert.deepEqual(await slackIdentity(client, undefined, "U1"), identity);
  await assert.rejects(slackIdentity(client, "T2"), /identity unavailable/);
  await assert.rejects(slackIdentity(client, undefined, "U2"), /identity unavailable/);
  await assert.rejects(slackIdentity(offline), /offline/);
});

test("upgrade uses a unique recorded channel or a matching Harness binding, never the incoming event", async () => {
  db.saveSession("200.1", "ses_unknown");
  db.saveSession("200.2", "ses_mixed", "C1");
  db.saveSession("200.3", "ses_recorded");
  const turn = (threadKey: string, sessionId: string, channelId: string) =>
    db.recordTurn({ threadKey, sessionId, channelId, userId: "user", outcome: "success" });
  turn("200.2", "ses_mixed", "C1");
  turn("200.2", "ses_mixed", "C2");
  turn("200.3", "ses_recorded", "C1");
  turn("200.3", "ses_replaced", "C2");
  const unsound = newHarnessSession("qa", "C2", "200.4");
  db.saveSession("200.4", unsound, "C1");
  const bound = newHarnessSession("qa", "C1", "200.5");
  db.saveSession("200.5", bound);
  await assert.rejects(db.getOrCreateSession(key("200.3"), "C1"), UnresolvedSlackThread);
  assert.equal(await migrateSlackThreads(client), 2);
  assert.equal(await migrateSlackThreads(client), 0);
  assert.equal(db.getSessionId(key("200.3")), "ses_recorded");
  assert.equal(db.getSessionId(key("200.5")), bound);
  assert.equal(bindingFor(bound).legacy_thread, "200.5");
  assert.equal(bindingFor(unsound).thread, "200.4");
  for (const ts of ["200.1", "200.2", "200.4"]) {
    assert.ok(db.getSessionId(ts));
    assert.equal(db.getSessionId(key(ts)), undefined);
    await assert.rejects(db.getOrCreateSession(key(ts), "C1"), UnresolvedSlackThread);
  }
});
