import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Action } from "./constants.js";

process.env.SESSIONS_DB_PATH = ":memory:";
const { getDb, closeDb } = await import("./db/index.js");
const jobs = await import("./db/jobs.js");
const { runJob, reviewJobRun } = await import("./job-runner.js");
assert.equal(getDb().name, ":memory:");
after(closeDb);

function draft(name: string, overrides: Partial<import("./db/jobs.js").CreateJobOpts> = {}) {
  const job = jobs.createJob({
    name, channelId: "source", threadTs: "original", createdBy: "owner", nextRunAt: 10,
    kind: "cron", cron: "0 8 * * *", prompt: "first", ...overrides,
  });
  const id = jobs.startRun(job.id, job.revision);
  jobs.finishRun(id, "ok", { postMarkdown: "draft" });
  return { job, id };
}

function recording(effect?: () => void) {
  const posts: { channel: string; thread_ts?: string; text: string }[] = [];
  const client = { conversations: { async members() { return { ok: true, members: ["owner"] }; } },
    chat: { async postMessage(post: typeof posts[number]) {
    posts.push(post);
    effect?.();
    return { ts: "delivered" };
  } } } as unknown as Parameters<typeof reviewJobRun>[3];
  return { client, posts };
}

test("membership is checked again at approval and a rejected check leaves the draft available", async () => {
  const { handleScheduleCommand } = await import("./handlers/schedule-commands.js");
  const { id, job } = draft("restricted");
  const { client, posts } = recording();
  const verified = client.conversations.members;
  client.conversations.members = async () => ({ ok: true, members: ["someone-else"] });
  for (const action of [Action.JOB_POST, Action.JOB_APPROVE] as const) {
    assert.match((await reviewJobRun(action, id, "owner", client))!, /couldn't verify/);
  }
  assert.match((await handleScheduleCommand("schedule approve restricted", "D1", "owner", client))!, /couldn't verify/);
  assert.equal(posts.length, 0);
  assert.equal(jobs.getJob(job.name)?.revision, job.revision);
  client.conversations.members = verified;
  assert.match((await reviewJobRun(Action.JOB_POST, id, "owner", client))!, /Posted/);
  assert.equal(posts.length, 1);
});

test("an edit during Slack membership lookup cancels the previous approval", async () => {
  const { id, job } = draft("edit-at-approval");
  const { client, posts } = recording();
  client.conversations.members = async () => {
    jobs.updateJob(job.id, { channelId: "other" });
    return { ok: true, members: ["owner"] };
  };
  assert.equal(await reviewJobRun(Action.JOB_POST, id, "owner", client), undefined);
  assert.equal(posts.length, 0);
  assert.equal(jobs.getJob(job.name)?.probation_remaining, 1);
});

test("a changed destination, pause/resume or command approval invalidates outstanding buttons", async () => {
  const { client, posts } = recording();
  for (const change of ["edit", "pause", "approve", "delete"]) {
    const { job, id } = draft(change);
    if (change === "edit") jobs.updateJob(job.id, { channelId: "elsewhere", prompt: "replacement" });
    if (change === "pause") {
      jobs.setJobEnabled(job.id, false);
      jobs.setJobEnabled(job.id, true);
    }
    if (change === "approve") assert.ok(jobs.decrementProbation(job.id, job.revision));
    if (change === "delete") jobs.deleteJob(job.id);
    const before = jobs.getJob(change);
    for (const action of [Action.JOB_POST, Action.JOB_APPROVE, Action.JOB_NEEDS_WORK, Action.JOB_PAUSE] as const) {
      assert.equal(await reviewJobRun(action, id, "owner", client), undefined);
    }
    assert.deepEqual(jobs.getJob(change), before);
  }
  assert.equal(posts.length, 0);
});

test("manual, legacy, incomplete, failed and pending-owner runs cannot trigger reviews", async () => {
  const { client, posts } = recording();
  const { job } = draft("not-reviewable");
  const manual = jobs.startRun(job.id);
  jobs.finishRun(manual, "ok", { postMarkdown: "manual" });
  const incomplete = jobs.startRun(job.id, job.revision);
  const failure = jobs.startRun(job.id, job.revision);
  jobs.finishRun(failure, "error", { error: "failed" });
  const pending = draft("pending");
  getDb().prepare("UPDATE scheduled_jobs SET owner_pending=1 WHERE id=?").run(pending.job.id);
  for (const id of [manual, incomplete, failure, pending.id]) {
    assert.equal(await reviewJobRun(Action.JOB_POST, id, "owner", client), undefined);
  }
  assert.equal((await runJob(jobs.getJob("pending")!, client, { manual: true })).status, "skipped");
  assert.equal(jobs.getRecentRuns(pending.job.id).length, 1);
  assert.equal(posts.length, 0);
  assert.equal(jobs.getJob(job.name)?.revision, job.revision);
});

test("quiet watchers and approval without posting activate once, with no channel posts", async () => {
  const { client, posts } = recording();
  for (const quiet of [true, false]) {
    const { id, job } = draft(quiet ? "watch" : "report", { kind: quiet ? "watcher" : "cron" });
    if (quiet) jobs.finishRun(id, "quiet", { snapshotJson: '{"seen":1}' });
    assert.ok(await reviewJobRun(quiet ? Action.JOB_POST : Action.JOB_APPROVE, id, "owner", client));
    assert.equal(await reviewJobRun(Action.JOB_POST, id, "owner", client), undefined);
    assert.equal(jobs.getJob(job.name)?.probation_remaining, 0);
    if (quiet) assert.equal(jobs.getLastSnapshot(job.id), '{"seen":1}');
  }
  assert.equal(posts.length, 0);
});

test("needs-work and pause each consume a decision, including other reviews of the same revision", async () => {
  const { client, posts } = recording();
  for (const action of [Action.JOB_PAUSE, Action.JOB_NEEDS_WORK] as const) {
    const { id, job } = draft(action);
    const other = jobs.startRun(job.id, job.revision);
    jobs.finishRun(other, "ok", { postMarkdown: "other" });
    assert.ok(await reviewJobRun(action, id, "owner", client));
    assert.equal(await reviewJobRun(Action.JOB_POST, other, "owner", client), undefined);
    assert.equal(await reviewJobRun(action, id, "owner", client), undefined);
    assert.equal(jobs.getJob(job.name)?.enabled, action === Action.JOB_PAUSE ? 0 : 1);
    assert.equal(jobs.getJob(job.name)?.probation_remaining, 1);
  }
  assert.equal(posts.length, 0);
});

test("an edit while forwarding a draft never approves the new destination", async () => {
  const { job, id } = draft("racing-edit");
  const { client, posts } = recording(() => jobs.updateJob(job.id, { channelId: "target" }));
  const result = await reviewJobRun(Action.JOB_POST, id, "owner", client);
  assert.match(result!, /changed during delivery/);
  assert.deepEqual(posts.map(p => [p.channel, p.thread_ts]), [["source", "original"]]);
  assert.equal(jobs.getJob(job.name)?.probation_remaining, 1);
  assert.equal(jobs.getJob(job.name)?.channel_id, "target");
});

test("a lost acknowledgement cannot resend a draft or grant approval", async () => {
  const { job, id } = draft("lost");
  const { client, posts } = recording(() => { throw new Error("private diagnostic"); });
  const result = await reviewJobRun(Action.JOB_POST, id, "owner", client);
  assert.match(result!, /couldn't confirm/);
  assert.doesNotMatch(result!, /private diagnostic/);
  assert.equal(await reviewJobRun(Action.JOB_POST, id, "owner", client), undefined);
  assert.equal(posts.length, 1);
  assert.equal(jobs.getJob(job.name)?.probation_remaining, 1);
});

test("advancing a one-shot does not invalidate its single review", async () => {
  const { job, id } = draft("one", { kind: "oneshot" });
  const { client, posts } = recording();
  assert.equal(jobs.claimDueJob(job, null), true);
  assert.equal(jobs.getJob(job.name)?.enabled, 0);
  assert.ok(await reviewJobRun(Action.JOB_POST, id, "owner", client));
  assert.equal(posts.length, 1);
  assert.equal(jobs.getJob(job.name)?.enabled, 0);
});
