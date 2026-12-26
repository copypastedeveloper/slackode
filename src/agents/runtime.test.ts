import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

test("upgrades preserve Harness bindings, archive older worktrees and leave historical usage unattributed", async t => {
  const tmp = mkdtempSync(join(tmpdir(), "slackode-upgrade-"));
  process.env.SESSIONS_DB_PATH = join(tmp, "sessions.db");
  // Open the original binding schema so the real startup migrations must run.
  const oldDb = new Database(process.env.SESSIONS_DB_PATH!);
  oldDb.exec(`CREATE TABLE harness_sessions (session_id TEXT PRIMARY KEY, purpose TEXT NOT NULL,
    scope TEXT NOT NULL, thread TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0)`);
  oldDb.exec(`CREATE TABLE turns (id INTEGER PRIMARY KEY, ts INTEGER, user_id TEXT, channel_id TEXT, channel_name TEXT,
    thread_key TEXT, session_id TEXT, agent TEXT, repo_name TEXT, tools_enabled TEXT, tools_used TEXT, skills_used TEXT,
    question_chars INTEGER, response_chars INTEGER, duration_ms INTEGER, step_count INTEGER, outcome TEXT, outcome_detail TEXT,
    compacted INTEGER);
    INSERT INTO turns (id, ts, session_id, outcome) VALUES (1, 1, 'ses_before', 'success')`);
  oldDb.exec(`CREATE TABLE coding_sessions (thread_key TEXT PRIMARY KEY, port INTEGER NOT NULL,
      opencode_session_id TEXT, worktree_path TEXT NOT NULL);
    INSERT INTO coding_sessions VALUES ('older', 4101, 'ses_older', '/old'), ('active', 0, 'harness_live', '/live')`);
  oldDb.close();
  // Exercise a second boot against the same file, with a fresh module cache.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    'import { getDb, closeDb } from "./src/db/index.ts"; getDb(); closeDb();']);
  const db = await import("../sessions.js");
  t.after(() => {
    db.closeDb();
    rmSync(tmp, { recursive: true, force: true });
  });
  const first = await db.getOrCreateSession("fresh", "fixture");
  assert.match(first.sessionId, /^harness_/);
  assert.deepEqual(await db.getOrCreateSession("fresh", "fixture"), first);
  assert.deepEqual(db.getDb().prepare("SELECT session_id, worktree_path FROM coding_sessions").all(),
    [{ session_id: "harness_live", worktree_path: "/live" }]);
  assert.deepEqual(db.getDb().prepare("SELECT session_id, worktree_path FROM archived_coding_sessions").all(),
    [{ session_id: "ses_older", worktree_path: "/old" }]);
  db.saveSession("unknown", "ses_unscoped");
  await assert.rejects(db.getOrCreateSession("unknown", "fixture"), /Unrecognized/);
  assert.equal(db.getSessionId("unknown"), "ses_unscoped");
  await assert.rejects(db.getOrCreateSession("fresh", "other"), /mismatch/);
  assert.deepEqual(db.getDb().prepare("SELECT model_key, activity FROM turns WHERE id=1").get(),
    { model_key: null, activity: null });
});
