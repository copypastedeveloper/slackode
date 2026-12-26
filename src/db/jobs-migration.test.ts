import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { Action } from "../constants.js";

test("existing jobs retain history but a pre-upgrade review cannot approve today's configuration", async t => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-upgrade-"));
  process.env.SESSIONS_DB_PATH = join(dir, "fixture.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new Database(process.env.SESSIONS_DB_PATH);
  old.exec(`
    CREATE TABLE scheduled_jobs (id TEXT PRIMARY KEY, name TEXT, channel_id TEXT, enabled INTEGER, next_run_at INTEGER,
      created_by TEXT, probation_remaining INTEGER, updated_at INTEGER);
    INSERT INTO scheduled_jobs VALUES ('old-job', 'weekly', 'C1', 1, 100, 'owner', 1, 50);
    CREATE TABLE job_runs (id TEXT PRIMARY KEY, job_id TEXT, started_at INTEGER, status TEXT,
      post_markdown TEXT, snapshot_json TEXT);
    INSERT INTO job_runs VALUES ('old-run', 'old-job', 30, 'ok', 'unchanged', '{"issues":3}');
  `);
  old.close();
  const { closeDb } = await import("./index.js");
  const jobs = await import("./jobs.js");
  try {
    assert.equal(jobs.getRun("old-run")?.review_revision, null);
    assert.equal(jobs.getRun("old-run")?.post_markdown, "unchanged");
    assert.equal(jobs.getRun("old-run")?.snapshot_json, '{"issues":3}');
    assert.equal(jobs.getRun("old-run")?.channel_id, null);
    assert.equal(jobs.getLastSnapshot("old-job"), undefined);
    assert.equal(jobs.claimJobReview("old-run", "owner", Action.JOB_POST), undefined);
    const [job] = jobs.getDueJobs(101);
    assert.equal(job.owner_pending, 0);
    assert.equal(job.revision, 0);
    assert.equal(job.probation_remaining, 1);
    assert.ok(jobs.claimDueJob(job, 200));
  } finally {
    closeDb();
  }
});
