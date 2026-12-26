import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  tmp, repo, db, ctx, names, steps, requests, askQuestion,
} from "./fixture.js";

const members = async () => ({ ok: true, members: [ctx.requester.id] });

test("a quiet watcher saves its snapshot, uses the job model and cannot schedule", async () => {
  const { runJob } = await import("../../src/job-runner.js");
  const jobs = await import("../../src/db/jobs.js");
  const job = jobs.createJob({ name: "watch", kind: "watcher", channelId: "room",
    createdBy: "U123", nextRunAt: 1, prompt: "Check for changes", cron: "0 9 * * *" });
  steps.push('NO_POST\n```snapshot\n{"count":2}\n```');
  const result = await runJob(job, { conversations: { members } } as unknown as Parameters<typeof runJob>[1], { manual: true });
  assert.equal(result.status, "quiet");
  assert.equal(jobs.getLastSnapshot(job.id), '{"count":2}');
  const body = requests.at(-1)!;
  assert.equal(body.model, "cheap-model");
  assert.doesNotMatch(JSON.stringify(body.messages), /You are a read-only Q&A assistant/);
  assert.equal(db.getDb().prepare("SELECT activity FROM turns WHERE user_id='job::watch'").pluck().get(), "job");
  assert.ok(!names(body).some(n => n.startsWith("scheduler_") || n === "knowledge_save_memory"));
});

test("a job cannot borrow another conversation's access or deliver after membership is lost", async () => {
  const { runJob, JOB_ACCESS_ERROR } = await import("../../src/job-runner.js");
  const jobs = await import("../../src/db/jobs.js");
  const job = jobs.createJob({ name: "restricted", kind: "watcher", channelId: "Cprivate",
    createdBy: ctx.requester.id, nextRunAt: 1, prompt: "Inspect private data", cron: "0 9 * * *" });
  const sent: string[] = [];
  const pages: (string | undefined)[] = [];
  let allowed = false;
  const client = {
    conversations: {
      async members({ channel, cursor }: { channel: string; cursor?: string }) {
        assert.equal(channel, "Cprivate");
        pages.push(cursor);
        if (!cursor) return { ok: true, members: [], response_metadata: { next_cursor: "next" } };
        return { ok: true, members: [allowed ? job.created_by : "other"] };
      },
      async open() { return { channel: { id: "Dreview" } }; },
    },
    chat: { async postMessage({ text }: { text: string }) { sent.push(text); return { ts: "1" }; } },
  } as unknown as Parameters<typeof runJob>[1];
  const before = requests.length;
  for (const manual of [false, true]) {
    assert.equal((await runJob(job, client, { manual })).error, JOB_ACCESS_ERROR);
  }
  assert.equal(requests.length, before);
  assert.deepEqual(pages, [undefined, "next", undefined, "next"]);
  allowed = true;
  steps.push(() => {
    allowed = false;
    return 'NO_POST\n```snapshot\n{"private_observation":42}\n```';
  });
  assert.equal((await runJob(job, client)).error, JOB_ACCESS_ERROR);
  assert.equal(requests.length, before + 1);
  assert.equal(jobs.getLastSnapshot(job.id), undefined);
  assert.equal(sent.length, 3);
  for (const text of sent) {
    assert.match(text, /couldn't verify/);
    assert.doesNotMatch(text, /private_observation|Inspect private data/);
  }
});

test("moving a watcher preserves the audit record without transferring its old snapshot", async () => {
  const { runJob } = await import("../../src/job-runner.js");
  const jobs = await import("../../src/db/jobs.js");
  const job = jobs.createJob({ name: "moving", kind: "watcher", channelId: "C1",
    createdBy: ctx.requester.id, nextRunAt: 1, prompt: "Check updates", cron: "0 9 * * *" });
  const old = jobs.startRun(job.id);
  jobs.finishRun(old, "quiet", { snapshotJson: '{"only_in_source":42}' });
  jobs.updateJob(job.id, { channelId: "C2" });
  assert.equal(jobs.getLastSnapshot(job.id), undefined);
  const client = { conversations: { members } } as unknown as Parameters<typeof runJob>[1];
  steps.push('NO_POST\n```snapshot\n{"now":2}\n```');
  assert.equal((await runJob(jobs.getJob(job.name)!, client, { manual: true })).status, "quiet");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /only_in_source/);
  assert.equal(jobs.getRun(old)?.snapshot_json, '{"only_in_source":42}');
  assert.equal(jobs.getLastSnapshot(job.id), '{"now":2}');
});

test("the scheduler reveals a private job prompt only to its owner in a DM", async () => {
  const jobs = await import("../../src/db/jobs.js");
  jobs.createJob({ name: "private-draft", kind: "cron", channelId: "C1", createdBy: ctx.requester.id,
    nextRunAt: 1, prompt: "owner-only-instruction", cron: "0 9 * * *" });
  for (const [kind, id, requester] of [["channel", "C1", ctx.requester.id], ["dm", "D1", "other"], ["dm", "D2", ctx.requester.id]]) {
    const { sessionId } = await db.getOrCreateSession("list-" + id, id);
    steps.push({ tool: "scheduler_list_scheduled_jobs", args: { include_all: true } }, "Listed");
    const result = await askQuestion({ sessionId, repo, question: "List jobs", isNewSession: true,
      ctx: { ...ctx, requester: { ...ctx.requester, id: requester }, place: { ...ctx.place, kind, id } } });
    assert.equal(result.text, "Listed");
    const sent = JSON.stringify(requests.at(-1)?.messages);
    assert.match(sent, /private-draft/);
    assert.equal(sent.includes("owner-only-instruction"), id === "D2");
  }
});

test("scheduler binds the requester, queues review and publishes a single approved draft", async () => {
  const jobs = await import("../../src/db/jobs.js");
  const { runJob, reviewJobRun } = await import("../../src/job-runner.js");
  const { Action } = await import("../../src/constants.js");
  const { schedulerArgs } = await import("../../src/agents/mcp.js");
  const access: Parameters<typeof schedulerArgs>[0] = { purpose: "qa", committed: 0, scope: "room",
    thread: "schedule-thread", requester: ctx.requester.id, surface: "slack", tools: [], scheduler: true, memoryWrite: false };
  const spoof = { created_by: "other", thread_ts: "other-thread" };
  assert.deepEqual(schedulerArgs(access, "create_scheduled_job", { ...spoof, channel_id: "room" }),
    { channel_id: "room", created_by: ctx.requester.id, thread_ts: "schedule-thread" });
  assert.equal(schedulerArgs(access, "create_scheduled_job", { ...spoof, channel_id: "elsewhere" }).thread_ts, undefined);
  const { sessionId } = await db.getOrCreateSession("schedule-thread", "room");
  steps.push("No scheduler");
  await askQuestion({ sessionId, ctx, repo, agent: "build-noscheduler", question: "Check permissions" });
  assert.ok(!names(requests.at(-1)!).some(name => name.startsWith("scheduler_")));
  steps.push({ tool: "scheduler_create_scheduled_job", args: {
    name: "daily-summary", when: "0 9 * * *", prompt: "Check reviews", kind: "report",
    channel_id: "room",
  } }, "Scheduled");
  const result = await askQuestion({ sessionId, ctx, repo, question: "Schedule the report", isNewSession: true });
  assert.equal(result.text, "Scheduled");
  const job = jobs.getJob("daily-summary");
  const tools = requests.at(-2)!.tools!.filter(t => t.function.name.startsWith("scheduler_"));
  assert.equal(tools.length, 3);
  assert.doesNotMatch(JSON.stringify(tools), /created_by|requested_by|thread_ts|private_reply/);
  assert.ok(job);
  assert.equal(job.created_by, ctx.requester.id);
  assert.equal(job.thread_ts, "schedule-thread");
  assert.equal(job.owner_pending, 0);
  assert.ok(jobs.getDueJobs(Math.floor(Date.now() / 1000)).some(j => j.id === job.id));
  assert.ok(jobs.claimDueJob(job, Math.floor(Date.now() / 1000) + 3600));

  const sent: { channel: string; thread_ts?: string; text: string;
    blocks?: { elements?: { action_id: string; value: string }[] }[] }[] = [];
  const client = {
    conversations: { members, async open({ users }: { users: string }) {
      assert.equal(users, ctx.requester.id);
      return { channel: { id: "review-dm" } };
    } },
    chat: { async postMessage(payload: typeof sent[number]) {
      sent.push(payload);
      return { ts: String(sent.length) };
    } },
  } as unknown as Parameters<typeof runJob>[1];
  const start = requests.length;
  steps.push("```post\nReviewed summary\n```");
  assert.equal((await runJob(job, client)).status, "ok");
  assert.deepEqual(sent.map(m => m.channel), ["review-dm", "review-dm", "review-dm"]);
  const button = sent.at(-1)!.blocks![0].elements!.find(b => b.action_id === Action.JOB_POST)!;
  assert.equal(jobs.getRun(button.value)?.post_markdown, "Reviewed summary");
  const approve = () => reviewJobRun(Action.JOB_POST, button.value, job.created_by, client);
  assert.equal(await reviewJobRun(Action.JOB_POST, button.value, "different", client), undefined);
  const results = await Promise.all([approve(), approve()]);
  assert.match(results[0]!, /Posted/);
  assert.equal(results[1], undefined);
  assert.equal(await approve(), undefined);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].channel, "room");
  assert.equal(sent[3].thread_ts, "schedule-thread");
  assert.match(sent[3].text, /Reviewed summary/);
  assert.equal(jobs.getJob(job.name)?.probation_remaining, 0);
  assert.equal(requests.length, start + 1);
});

test("a scheduled job paused during inference discards the response before delivery", async () => {
  const jobs = await import("../../src/db/jobs.js");
  const { runJob } = await import("../../src/job-runner.js");
  const job = jobs.createJob({ name: "pause-flight", kind: "watcher", prompt: "check", channelId: "room",
    createdBy: "U123", nextRunAt: 1, cron: "0 9 * * *" });
  steps.push(() => {
    jobs.setJobEnabled(job.id, false);
    return "old content";
  });
  let attempts = 0;
  const client = { conversations: { members, async open() { attempts++; } }, chat: { async postMessage() { attempts++; } } };
  assert.equal((await runJob(job, client as unknown as Parameters<typeof runJob>[1])).status, "skipped");
  assert.equal(attempts, 0);
  assert.equal(jobs.getRecentRuns(job.id)[0].status, "skipped");
  assert.equal(jobs.getJob(job.name)!.last_status, null);
});

test("a report uploads only its own job artifact and removes its scratch directory", async () => {
  const { runJob } = await import("../../src/job-runner.js");
  const jobs = await import("../../src/db/jobs.js");
  const job = jobs.createJob({ name: "report", kind: "cron", channelId: "room",
    createdBy: "U123", nextRunAt: 1, prompt: "Create a report", cron: "0 9 * * *" });
  const sent: string[] = [];
  const uploads: string[] = [];
  const client = {
    conversations: { members },
    chat: { async postMessage({ text }: {text: string}) { sent.push(text); return { ts: "test.ts" }; } },
    files: { async uploadV2({ file }: {file: string}) {
      uploads.push(file);
      assert.equal(readFileSync(file, "utf8"), "sample,42");
      return { files: [{ id: "F123" }] };
    } },
  };
  steps.push({ tool: "write_artifact", args: { filename: "sample.csv", content: "sample,42" } },
    body => {
      const path = JSON.stringify(body.messages.at(-1)).match(/\/tmp\/jobs\/[a-f0-9-]+\/sample\.csv/)?.[0];
      return "```post\nReport ready\n```\n```uploads\n" + path + "\n" + db.getDb().name + "\n```";
    });
  const result = await runJob(job, client as unknown as Parameters<typeof runJob>[1], { manual: true });
  assert.equal(result.status, "ok");
  assert.equal(uploads.length, 1);
  assert.ok(!existsSync(uploads[0]));
  assert.ok(sent[0].includes("Report ready"));
  assert.ok(sent[1].includes("could not be uploaded"));
});

test("an isolated scheduled script returns binary artifacts through the existing Slack upload path",
  { skip: !process.env.HARNESS_TEST_COMMANDS }, async () => {
    const { runJob } = await import("../../src/job-runner.js");
    const { createJob } = await import("../../src/db/jobs.js");
    const job = createJob({ name: "script", kind: "cron", channelId: "room",
      createdBy: "U123", nextRunAt: 1, prompt: "Run the script", cron: "0 9 * * *" });
    const uploads: { path: string; content: Buffer }[] = [];
    const client = {
      conversations: { members },
      chat: { async postMessage() { return { ts: "report.ts" }; } },
      files: { async uploadV2({ file }: {file: string}) {
        uploads.push({ path: file, content: readFileSync(file) });
        return { files: [{ id: "F456" }] };
      } },
    };
    const scripts = join(tmp, "scheduled-scripts");
    mkdirSync(scripts);
    db.upsertRepo("scheduled-scripts", "https://example.invalid/scheduled-scripts", scripts, false);
    writeFileSync(join(scripts, "make_report.sh"),
      'printf "\\000\\377\\012" > "$SCRATCH_DIR/report.bin"\n' +
      'ln -s /etc/hosts "$SCRATCH_DIR/link"\necho "finished run"\n');
    process.env.HARNESS_COMMAND_IMAGE = "slackode-commands:local";
    let result;
    try {
      steps.push(
        { tool: "write_artifact", args: { filename: "source data", content: "ready" } },
        { tool: "bash", args: { repo: "scheduled-scripts", command:
          'test "$(cat "$SCRATCH_DIR/source data")" = ready && bash make_report.sh' } },
        { tool: "bash", args: { command: 'echo incomplete > "$SCRATCH_DIR/report.bin"; exit 1' } },
        { tool: "bash", args: { command:
          'cd "$SCRATCH_DIR" && test -f report.bin && test ! -e link && rm "source data" && ' +
          'printf "done" >> report.bin && echo "finished run"' } }, body => {
        const output = JSON.stringify(body.messages.at(-1));
        const path = output.match(/\/tmp\/jobs\/[a-f0-9-]+\/report\.bin/)?.[0];
        return "```post\nReport\n```\n```uploads\n" + path + "\n```";
      });
      result = await runJob(job, client as unknown as Parameters<typeof runJob>[1], { manual: true });
    } finally {
      delete process.env.HARNESS_COMMAND_IMAGE;
    }
    assert.equal(result.status, "ok");
    const output = JSON.stringify(requests.at(-1)!.messages.at(-1));
    assert.ok(output.includes("finished run"), output.slice(0, 320));
    assert.ok(!output.includes("/link"));
    assert.ok(!output.includes("source data"));
    assert.equal(uploads.length, 1);
    assert.deepEqual(uploads[0].content, Buffer.from([0, 255, 10, 100, 111, 110, 101]));
    assert.equal(existsSync(uploads[0].path), false);
  });
