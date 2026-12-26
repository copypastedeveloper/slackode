import assert from "node:assert/strict";
import { after, test } from "node:test";

process.env.SESSIONS_DB_PATH = ":memory:";
const { closeDb, getDb } = await import("../db/index.js");
const { bindingFor, newHarnessSession, reserveHistory } = await import("./runtime.js");
const { runToolWrite, pendingWrites, toolHolds, acknowledgeToolWrites, reconcileWrite, UnconfirmedWrite } =
  await import("./tool-writes.js");
after(closeDb);

function reserve(sessionId: string) {
  return { sessionId, candidate: reserveHistory(sessionId, bindingFor(sessionId)).target };
}

test("a superseded writer cannot send, and another conversation can use the same method", async () => {
  const session = newHarnessSession("qa", "C1", "first");
  const stale = reserve(session);
  const turn = reserve(session);
  const unrelated = reserve(newHarnessSession("qa", "C1", "second"));
  let attempts = 0;
  const send = async () => ++attempts;
  await assert.rejects(runToolWrite(stale, "board", "publish", send), /no longer owns/);
  assert.equal(attempts, 0);
  const lost = runToolWrite(turn, "board", "publish", async () => {
    attempts++;
    assert.equal(toolHolds(session)[0].returned, 0);
    throw new Error("private service diagnostic");
  });
  await assert.rejects(lost, UnconfirmedWrite);
  const next = reserve(session);
  await assert.rejects(runToolWrite(next, "board", "publish", send), UnconfirmedWrite);
  assert.equal(attempts, 1);
  assert.equal(await runToolWrite(unrelated, "board", "publish", send), 2);
  assert.equal(await runToolWrite(next, "other", "publish", send), 3);
  assert.equal(await runToolWrite(next, "board", "archive", send), 4);
  acknowledgeToolWrites(next, []);
  acknowledgeToolWrites(unrelated, []);
  const pending = toolHolds(session);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].candidate, turn.candidate);
  assert.doesNotMatch(JSON.stringify(pending), /diagnostic/);
  assert.equal(reconcileWrite(pending[0].id, "absent", "admin", () => false), "recorded");
  assert.equal(attempts, 4);
  assert.equal(toolHolds(session).length, 0);
});

test("an interrupted commit retains every returned write until review and an acknowledged notice", async () => {
  const session = newHarnessSession("coding", "C2", "coding-thread");
  const turn = reserve(session);
  for (const item of [1, 2]) await runToolWrite(turn, "board", "update", async () => item);
  assert.throws(getDb().transaction(() => {
    acknowledgeToolWrites(turn, []);
    assert.equal(toolHolds(session).length, 0);
    throw new Error("rolled back");
  }), /rolled back/);
  const receipts = toolHolds(session);
  assert.equal(receipts.length, 2);
  const next = reserve(session);
  assert.ok(receipts.every(row => row.returned === 1));
  for (const { id } of receipts) {
    assert.equal(reconcileWrite(id, "applied", "admin", s => s === session), "active");
    assert.equal(reconcileWrite(id, "applied", "admin", () => false), "recorded");
    assert.equal(reconcileWrite(id, "absent", "admin", () => false), "missing");
  }
  assert.ok(!pendingWrites().some(row => row.session_id === session));
  await assert.rejects(runToolWrite(next, "board", "update", async () => 3), UnconfirmedWrite);
  acknowledgeToolWrites(next, [receipts[0].id]);
  assert.equal(toolHolds(session).length, 1);
  acknowledgeToolWrites(next, [receipts[1].id]);
  assert.equal(toolHolds(session).length, 0);
});

test("a replacement session on the same scoped thread cannot bypass an old write receipt", async () => {
  for (const purpose of ["qa", "coding"] as const) {
    const old = reserve(newHarnessSession(purpose, "C1", "restarted"));
    const other = reserve(newHarnessSession(purpose, "C2", "restarted"));
    let attempts = 0;
    await assert.rejects(runToolWrite(old, "board", "publish", async () => {
      attempts++;
      throw new Error("lost reply");
    }), UnconfirmedWrite);
    const receipt = toolHolds(old.sessionId)[0].id;
    const next = reserve(newHarnessSession(purpose, "C1", "restarted"));
    assert.deepEqual(toolHolds(next.sessionId).map(r => r.id), [receipt]);
    assert.deepEqual(toolHolds(other.sessionId), []);
    await assert.rejects(runToolWrite(next, "board", "publish", async () => ++attempts), UnconfirmedWrite);
    assert.equal(reconcileWrite(receipt, "applied", "admin", () => false), "recorded");
    acknowledgeToolWrites(other, [receipt]);
    await assert.rejects(runToolWrite(next, "board", "publish", async () => ++attempts), UnconfirmedWrite);
    assert.equal(attempts, 1);
    acknowledgeToolWrites(next, [receipt]);
    assert.deepEqual(toolHolds(next.sessionId), []);
    assert.deepEqual(toolHolds(old.sessionId), []);
  }
  // Non-conversational helpers reuse constant thread labels for unrelated tasks.
  const helper = reserve(newHarnessSession("enrich", "C1", "enrichment"));
  await assert.rejects(runToolWrite(helper, "board", "publish", async () => { throw new Error(); }), UnconfirmedWrite);
  assert.deepEqual(toolHolds(newHarnessSession("enrich", "C1", "enrichment")), []);
});
