import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { contextHistory, gitTool, hasGit, queryGit } from "./git.js";

const tmp = mkdtempSync(join(tmpdir(), "harness-git-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const root = join(tmp, "repo");
mkdirSync(join(root, "src"), { recursive: true });
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Tester", "-c",
  "user.email=person@example.invalid", ...args], { cwd: root, encoding: "utf8", stdio: "pipe",
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
function commit(title: string) {
  git("add", "--all");
  git("commit", "-m", title);
  return git("rev-parse", "HEAD");
}
const signal = new AbortController().signal;
const run = (operation: string, args: Record<string, unknown> = {}) => queryGit(root, { operation, ...args }, signal);
git("init", "-b", "main");
writeFileSync(join(root, "src/a file.ts"), "first\noriginal\n");
writeFileSync(join(root, "src/b.ts"), "second\n");
writeFileSync(join(root, "src/.env.local"), "private data");
writeFileSync(join(root, "private.pem"), "private data");
const initial = commit("Seed files");
git("switch", "-c", "unrelated");
writeFileSync(join(root, "src/b.ts"), "other branch\n");
const unrelated = commit("Unpublished work");
git("switch", "main");
writeFileSync(join(root, "src/.env.local"), "changed private data");
commit("Private file only");
writeFileSync(join(root, "src/a file.ts"), "first\nnew line\nthird\n");
writeFileSync(join(root, "opencode.json"), "private data");
symlinkSync("../outside", join(root, "linked"));
const latest = commit("Replace second line");

test("file history, hotspots and change counts use committed data and filter excluded names", async () => {
  const history = await run("log", { limit: 1 });
  assert.equal(history.sha, latest);
  assert.equal(history.nextOffset, 2);
  assert.match(JSON.stringify(history.rows), /Replace second line/);
  const older = await run("log", { offset: 2 });
  assert.equal(older.rows.length, 1);
  assert.match(JSON.stringify(older.rows), /Seed files/);
  const hot = await run("hotspots", { path: "src" });
  assert.deepEqual(hot.rows, [{ file: "src/a file.ts", commits: 2 }, { file: "src/b.ts", commits: 1 }]);
  const changed = await run("changes", { path: "src/a file.ts" });
  assert.deepEqual(changed.rows, [{ file: "src/a file.ts", added: "2", removed: "1" }]);
  const first = await run("changes", { commit: initial.slice(0, 10) });
  assert.equal(first.rows.length, 2);
  assert.doesNotMatch(JSON.stringify([history, older, hot, changed, first]), /private|opencode\.json|\.env|unpublished|example\.invalid/i);
});

test("a root commit and a later file patch retain line numbers and correctly page authorship", async () => {
  const path = "src/a file.ts";
  const first = await run("diff", { path, commit: initial });
  assert.match(first.rows.join("\n"), /\+original/);
  const patch = await run("diff", { path });
  assert.match(patch.rows.join("\n"), /-original\n\+new line\n\+third/);
  const blame = await run("blame", { path, limit: 1 });
  assert.deepEqual(blame.rows, [{ line: 1, author: "Tester", subject: "Seed files", commit: initial }]);
  assert.equal(blame.nextOffset, 2);
  const next = await run("blame", { path, offset: 2 });
  assert.deepEqual(next.rows, [2, 3].map(line => ({ line, author: "Tester", subject: "Replace second line", commit: latest })));
  assert.equal(next.nextOffset, undefined);
});

test("no arbitrary arguments, unrelated objects, directory patches, excluded paths or link targets", async () => {
  for (const path of ["../outside", ".git/config", "opencode.json", "src/.env.local", "src/.ENV.local",
      "keys/private.pem", ".opencode/plugins/test.js", "/tmp/x", ":(exclude)**", "src//a", "a\0b"]) {
    await assert.rejects(run("log", { path }));
  }
  for (const path of ["src", "linked", "missing"]) await assert.rejects(run("diff", { path }));
  for (const commit of ["--stat", "main", "HEAD~1", "HEAD:src/b.ts", unrelated]) await assert.rejects(run("log", { commit }));
  await assert.rejects(run("worktree"));
  await assert.rejects(run("push"));
  await assert.rejects(run("log", { command: "status" }));
  await assert.rejects(run("log", { limit: 3000 }));
  assert.equal(hasGit(join(root, "src")), false);
  await assert.rejects(queryGit(join(root, "src"), { operation: "log" }, signal));
  await assert.rejects(queryGit(root, { operation: "log" }, AbortSignal.abort()), /abort/i);
  assert.equal(git("rev-parse", "HEAD"), latest);
  assert.equal(git("status", "--porcelain"), "");
});

test("context generation reads real counts and falls back to a full refresh on invalid or rewritten history", async () => {
  const delta = await contextHistory(root, latest, initial);
  assert.equal(delta.incremental, true);
  assert.match(delta.log, /Replace second line/);
  assert.match(delta.diffstat, /\+2 -1 src\/a file\.ts/);
  assert.match(delta.top, /^2 src\/a file\.ts/);
  assert.doesNotMatch(JSON.stringify(delta), /Private file only|opencode\.json|\.env|unpublished/i);
  for (const checkpoint of [null, "invalid", unrelated]) {
    const full = await contextHistory(root, latest, checkpoint);
    assert.equal(full.incremental, false);
    assert.match(full.log, /Seed files/);
    assert.equal(full.diffstat, "");
  }
});

test("approved worktree queries show only that draft and never execute a configured diff driver", async () => {
  assert.equal(gitTool(false).schema.properties.operation.enum.includes("worktree"), false);
  const draft = join(tmp, "draft");
  git("worktree", "add", "--detach", draft, latest);
  const path = "src/a file.ts";
  writeFileSync(join(draft, path), "draft only\n");
  writeFileSync(join(draft, "added.txt"), "new content");
  writeFileSync(join(draft, ".env"), "private");
  const marker = join(tmp, "called");
  git("config", "diff.external", "touch " + marker);
  const inspect = (key?: string) => queryGit(draft, { operation: "worktree", path: key }, signal, true);
  const status = await inspect();
  assert.deepEqual(status.rows, [" M src/a file.ts", "?? added.txt"]);
  const patch = await inspect(path);
  assert.match(patch.rows.join("\n"), /\+draft only/);
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(join(root, path), "utf8"), "first\nnew line\nthird\n");
  git("config", "filter.test.clean", "touch " + marker);
  await assert.rejects(inspect());
  assert.equal(existsSync(marker), false);
});
