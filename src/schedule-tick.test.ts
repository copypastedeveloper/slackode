import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";

process.env.SESSIONS_DB_PATH = ":memory:";
const { closeDb, getDb } = await import("./db/index.js");
const { createJob, getJob, setJobEnabled, updateJob, reassignJobOwner, deleteJob } = await import("./db/jobs.js");
const { runDueJobs } = await import("./schedule-tick.js");
assert.equal(getDb().name, ":memory:");
afterEach(() => { getDb().exec("DELETE FROM scheduled_jobs"); });
after(closeDb);

test("the scheduler advances each slot before work, preserving the original time and the 24h cutoff", async () => {
  const now = Date.UTC(2026, 0, 1) / 1000;
  const base = { createdBy: "fixture", channelId: "test", prompt: "test", timezone: "UTC" };
  createJob({ ...base, name: "expired", kind: "oneshot", runAt: now - 90000, nextRunAt: now - 90000 });
  createJob({ ...base, name: "late", kind: "cron", cron: "0 * * * *", nextRunAt: now - 86401 });
  createJob({ ...base, name: "once", kind: "oneshot", runAt: now - 86400, nextRunAt: now - 86400 });
  createJob({ ...base, name: "watch", kind: "watcher", cron: "*/5 * * * *", nextRunAt: now });
  createJob({ ...base, name: "later", kind: "oneshot", runAt: now + 1, nextRunAt: now + 1 });

  const actions: string[] = [];
  const tick = () => runDueJobs({
    async skipped(job, missedByMs) {
      const advanced = getJob(job.name)!;
      assert.equal(advanced.last_status, "skipped");
      if (job.kind === "oneshot") {
        assert.equal(missedByMs, 90000000);
        assert.equal(advanced.enabled, 0);
        assert.equal(advanced.next_run_at, null);
      } else {
        assert.equal(missedByMs, 86401000);
        assert.equal(advanced.next_run_at, now + 3600);
      }
      assert.equal(getDb().prepare("SELECT 1 FROM job_runs WHERE job_id=?").get(job.id), undefined);
      actions.push("skip " + job.name);
    },
    async run(job) {
      const advanced = getJob(job.name)!;
      if (job.kind === "oneshot") {
        assert.equal(job.next_run_at, now - 86400);
        assert.equal(advanced.enabled, 0);
        assert.equal(advanced.next_run_at, null);
      } else {
        assert.equal(job.next_run_at, now);
        assert.equal(advanced.next_run_at, now + 300);
      }
      actions.push("run " + job.name);
      await new Promise(resolve => setImmediate(resolve));
      actions.push("end " + job.name);
    },
  }, () => now * 1000);
  await tick();
  await tick();
  assert.deepEqual(actions, ["skip expired", "skip late", "run once", "end once", "run watch", "end watch"]);
});

test("a waiting tick skips changed, paused, deleted, unconfirmed and already claimed slots", async () => {
  const now = 1000000;
  const base = { createdBy: "fixture", channelId: "test", prompt: "first", timezone: "UTC",
    kind: "cron" as const, cron: "0 * * * *", nextRunAt: now };
  createJob({ ...base, name: "slow", nextRunAt: now - 1 });
  createJob({ ...base, name: "shared" });
  const edited = createJob({ ...base, name: "edited" });
  const paused = createJob({ ...base, name: "paused" });
  const removed = createJob({ ...base, name: "removed" });
  const pending = createJob({ ...base, name: "pending", ownerPending: true });
  const events: string[] = [];
  const tick = () => runDueJobs({
    async skipped() { assert.fail("No expired slots"); },
    async run(job) {
      events.push(job.name + " " + job.prompt);
      if (job.name !== "slow") return;
      setJobEnabled(paused.id, false);
      deleteJob(removed.id);
      updateJob(edited.id, { prompt: "second" }); // same due time, same clock second
      await tick();
    },
  }, () => now * 1000);
  await tick();
  assert.deepEqual(events.sort(), ["edited second", "shared first", "slow first"]);
  assert.equal(getJob("paused")!.next_run_at, now);
  assert.equal(getJob("pending")!.next_run_at, now);
  assert.equal(reassignJobOwner(pending.id, "owner")?.created_by, "owner");
  assert.equal(reassignJobOwner(pending.id, "different"), undefined);
  await tick();
  assert.equal(events.at(-1), "pending first");
  assert.equal(events.length, 4);
});

test("an edit that preserves the slot waits for a fresh tick", async () => {
  const now = 1100000;
  const base = { createdBy: "fixture", channelId: "test", prompt: "old", kind: "oneshot" as const };
  createJob({ ...base, name: "earlier", nextRunAt: now - 1 });
  const later = createJob({ ...base, name: "changed", nextRunAt: now });
  const seen: string[] = [];
  const tick = () => runDueJobs({
    async skipped() { assert.fail("No expired slots"); },
    async run(job) {
      seen.push(job.prompt);
      if (job.name === "earlier") updateJob(later.id, { prompt: "new" });
    },
  }, () => now * 1000);
  await tick();
  assert.deepEqual(seen, ["old"]);
  assert.equal(getJob("changed")!.next_run_at, now);
  await tick();
  assert.deepEqual(seen, ["old", "new"]);
});
