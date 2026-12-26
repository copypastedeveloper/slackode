import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

test("enrollment affects new sessions only and upgrades leave old usage unattributed", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "slackode-rollout-"));
  Object.assign(process.env, {
    SESSIONS_DB_PATH: join(tmp, "sessions.db"), AGENT_RUNTIME: "opencode",
    HARNESS_QA_SCOPES: "fixture", HARNESS_SCOPES: "all-modes",
  });
  // Open the original binding schema so the real startup migrations must run.
  const oldDb = new Database(process.env.SESSIONS_DB_PATH!);
  oldDb.exec(`CREATE TABLE harness_sessions (session_id TEXT PRIMARY KEY, purpose TEXT NOT NULL,
    scope TEXT NOT NULL, thread TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0)`);
  oldDb.exec(`CREATE TABLE turns (id INTEGER PRIMARY KEY, ts INTEGER, user_id TEXT, channel_id TEXT, channel_name TEXT,
    thread_key TEXT, session_id TEXT, agent TEXT, repo_name TEXT, tools_enabled TEXT, tools_used TEXT, skills_used TEXT,
    question_chars INTEGER, response_chars INTEGER, duration_ms INTEGER, step_count INTEGER, outcome TEXT, outcome_detail TEXT,
    compacted INTEGER);
    INSERT INTO turns (id, ts, session_id, outcome) VALUES (1, 1, 'ses_before', 'success')`);
  oldDb.close();
  const db = await import("../sessions.js");
  const { runtimeFor, usesHarness } = await import("./runtime.js");
  t.after(() => {
    db.closeDb();
    rmSync(tmp, { recursive: true, force: true });
  });
  db.saveSession("legacy", "ses_original", "fixture");
  assert.equal(usesHarness("legacy", "fixture"), false);
  assert.equal(usesHarness("fresh", "fixture"), true);
  assert.equal(usesHarness("fresh", "other"), false);
  assert.equal(runtimeFor("fixture"), "opencode");
  for (const purpose of ["job", "enrich", "coding"] as const) {
    assert.equal(runtimeFor("fixture", purpose), "opencode");
    assert.equal(runtimeFor("all-modes", purpose), "harness");
  }
  assert.equal(usesHarness("fresh", "all-modes"), true);
  const first = await db.getOrCreateSession("fresh", "fixture");
  process.env.HARNESS_QA_SCOPES = "";
  assert.equal(usesHarness("fresh", "fixture"), true);
  assert.equal((await db.getOrCreateSession("fresh", "fixture")).sessionId, first.sessionId);
  assert.equal(usesHarness("next", "fixture"), false);
  await assert.rejects(db.getOrCreateSession("fresh", "other"), /mismatch/);
  assert.deepEqual(db.getDb().prepare("SELECT model_key, activity FROM turns WHERE id=1").get(),
    { model_key: null, activity: null });
});
