import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "coding worktrees-"));
const dir = join(root, "main checkout"), origin = join(root, "origin");
const env = {
  PATH: process.env.PATH, HOME: root, REPO_DIR: dir,
  SESSIONS_DB_PATH: join(root, "application.db"), HARNESS_CODING_RECOVERY: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
};
Object.assign(process.env, env);
const db = await import("./sessions.js");
const coding = await import("./coding-session.js");
const { syncMode, removeSessionWorktree } = await import("./worktrees.js");
after(() => { db.closeDb(); rmSync(root, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", [
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
], { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
git(root, "init", "-b", "main", origin);
writeFileSync(join(origin, "source"), "Base");
git(origin, "add", "source");
git(origin, "commit", "-m", "Seed");
git(root, "clone", origin, dir);
assert.equal(db.getDb().name, env.SESSIONS_DB_PATH);
db.upsertRepo("fixture", origin, dir, true);

test("a crash just after checkout leaves a recoverable reservation and the same thread can start again", async () => {
  const thread = "1700000000.000191";
  // The child exits after real Git has created the checkout, before app initialization.
  const worker = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const run = child.execFileSync;
    child.execFileSync = (file, args, opts) => {
      const result = run(file, args, opts);
      if (file === "git" && args[0] === "worktree" && args[1] === "add") process.exit(73);
      return result;
    };
    syncBuiltinESMExports();
    const { createCodingSession } = await import("./src/coding-session.ts");
    await createCodingSession("${thread}", "U", "C", "code", "test", "fixture");
  `], { env, timeout: 15_000, encoding: "utf8" });
  assert.equal(worker.status, 73, worker.stderr);
  const row = db.getCodingSession(thread);
  assert.equal(row?.status, "starting");
  assert.ok(row && existsSync(row.worktree_path));
  assert.equal(syncMode(dir, db.getDb()), "fetch");
  coding.cleanupOrphanedSessions();
  assert.ok(!db.getCodingSession(thread));
  assert.ok(!existsSync(row.worktree_path));
  assert.equal(syncMode(dir, db.getDb()), "pull");
  const next = await coding.createCodingSession(thread, "U", "C", "code", "test", "fixture");
  assert.notEqual(next.branch, row.branch);
  assert.equal(git(dir, "rev-parse", row.branch), git(origin, "rev-parse", "HEAD"));
  await coding.destroyCodingSession(thread);
  assert.equal(syncMode(dir, db.getDb()), "pull");
});

test("manual and hourly sync require all linked worktrees to match idle suspended drafts", async () => {
  const thread = "1700000000.000193";
  const session = await coding.createCodingSession(thread, "U", "C", "code", "paused", "fixture");
  const mode = (expected: string) => {
    assert.equal(syncMode(dir, db.getDb()), expected);
    assert.equal(syncMode(dir), expected);
  };
  mode("fetch");
  db.updateCodingSessionStatus(thread, "suspended");
  mode("fetch");
  db.getDb().prepare("INSERT INTO harness_coding_drafts VALUES (?,?, 'fixture', 'iv', 'tag')")
    .run(thread, session.sessionId);
  mode("linked");
  db.getDb().prepare("INSERT INTO harness_coding_commands (thread_key,session_id,candidate,token,daemon) VALUES (?,?,'c','t','d')")
    .run(thread, session.sessionId);
  mode("fetch");
  db.getDb().prepare("DELETE FROM harness_coding_commands WHERE thread_key=?").run(thread);
  git(dir, "worktree", "lock", session.worktreePath);
  mode("fetch");
  git(dir, "worktree", "unlock", session.worktreePath);
  const other = await coding.createCodingSession("1700000000.000194", "U", "C", "code", "busy", "fixture");
  mode("fetch");
  await coding.destroyCodingSession(other.threadKey);
  mode("linked");
  await coding.destroyCodingSession(thread);
  mode("pull");
});

test("a linked worktree parent cannot redirect coding into another directory", async () => {
  const folder = join(dir, ".worktrees");
  const outside = join(root, "personal");
  mkdirSync(outside);
  symlinkSync(outside, folder);
  try {
    await assert.rejects(coding.createCodingSession("1700000000.000195", "U", "C", "code", "test", "fixture"),
      /location is unavailable/);
    assert.ok(!existsSync(join(outside, "1700000000-000195")));
    assert.equal(syncMode(dir, db.getDb()), "pull");
  } finally {
    rmSync(folder);
  }
});

test("only generated references seed a worktree and rules never become agent profiles", async () => {
  const { seedReferences } = await import("./context-gen.js");
  const { repoAgents } = await import("./agents/guidance.js");
  const target = join(root, "references");
  const from = join(dir, ".agents/rules");
  const to = join(target, ".agents/rules");
  mkdirSync(from, { recursive: true });
  mkdirSync(to, { recursive: true });
  writeFileSync(join(from, "repo-overview.md"), "generated");
  writeFileSync(join(from, "directory-map.md"), "generated map");
  writeFileSync(join(from, "team.md"), "shared only");
  writeFileSync(join(to, "directory-map.md"), "tracked map");
  symlinkSync(join(origin, "source"), join(to, "conventions.md"));
  writeFileSync(join(from, "conventions.md"), "generated conventions");
  seedReferences(dir, target);
  assert.equal(readFileSync(join(to, "repo-overview.md"), "utf8"), "generated");
  assert.equal(readFileSync(join(to, "directory-map.md"), "utf8"), "tracked map");
  assert.equal(readFileSync(join(origin, "source"), "utf8"), "Base");
  assert.ok(!existsSync(join(to, "team.md")));
  assert.deepEqual(repoAgents(target), []);
});

test("checkout initialization failure leaves no live session or working directory", async () => {
  const thread = "1700000000.000192";
  symlinkSync("source", join(origin, ".agents"));
  git(origin, "add", ".agents");
  git(origin, "commit", "-m", "Unusable configuration");
  await assert.rejects(coding.createCodingSession(thread, "U", "C", "code", "blocked", "fixture"), /Linked worktree/);
  assert.ok(!db.getCodingSession(thread));
  assert.equal(syncMode(dir, db.getDb()), "pull");
  assert.ok(!existsSync(join(dir, ".worktrees", "1700000000-000192")));
});

test("cleanup preserves unregistered files, switched branches, locked worktrees and outside paths", () => {
  const folder = join(dir, ".worktrees");
  mkdirSync(join(folder, "other"), { recursive: true });
  const marker = join(folder, "other", "draft");
  writeFileSync(marker, "unknown");
  removeSessionWorktree(dir, { worktree_path: join(folder, "other"), branch: "bot/other" });
  assert.equal(readFileSync(marker, "utf8"), "unknown");
  const worktree = join(folder, "new location");
  git(dir, "worktree", "add", "-b", "bot/other", worktree, "main");
  git(dir, "worktree", "lock", worktree);
  removeSessionWorktree(dir, { worktree_path: worktree, branch: "bot/other" });
  assert.ok(existsSync(worktree));
  git(dir, "worktree", "unlock", worktree);
  git(worktree, "switch", "-c", "operator");
  removeSessionWorktree(dir, { worktree_path: worktree, branch: "bot/other" });
  assert.equal(git(worktree, "branch", "--show-current"), "operator");
  const outside = join(root, "outside");
  git(dir, "worktree", "add", "-b", "bot/outside", outside, "main");
  removeSessionWorktree(dir, { worktree_path: outside, branch: "bot/outside" });
  assert.ok(existsSync(outside));
  assert.equal(syncMode(dir, db.getDb()), "fetch");
});
