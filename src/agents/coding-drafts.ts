/** Single-controller recovery for approved Harness work. No network, model, push or PR during restore. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { BOT_MANAGED_PATHS } from "../constants.js";
import { decrypt, encrypt } from "../crypto.js";
import { getDb } from "../db/index.js";
import { getCodingSession, SessionStatus, type CodingSessionRow } from "../db/coding.js";
import { getRepo } from "../db/repos.js";
import { hasRole } from "../db/permissions.js";
import type { SlackIdentity } from "../db/slack-threads.js";
import { visibleGitPath } from "./git.js";
import { historyPath } from "./history.js";
import { bindingFor, isHarness } from "./runtime.js";
import { requireIdleCodingCommand } from "./coding-sandbox.js";

type File = { path: string; contents: string | null; mode?: number };
interface Draft extends SlackIdentity {
  session: string;
  user: string;
  channel: string;
  thread: string;
  repo: string;
  url: string;
  branch: string;
  agent: string;
  base: string;
  revision: string | null;
  history: string | null;
  approved: boolean;
  files: File[];
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("Coding draft verification failed");
}

export function draftRecoveryEnabled() {
  return process.env.HARNESS_CODING_RECOVERY === "1";
}

export function checkDraftKey() {
  if (!/^[a-fA-F0-9]{64}$/.test(process.env.CONFIG_ENCRYPTION_KEY ?? "")) {
    throw new Error("Harness coding recovery requires CONFIG_ENCRYPTION_KEY");
  }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects",
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 20_000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
  });
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function verifyOrigin(root: string, url: string) {
  check(stat(join(root, ".git"))?.isDirectory() && git(root, "remote", "get-url", "origin").trim() === url);
}

const managed = (name: string) => BOT_MANAGED_PATHS.some(path => name === path || name.startsWith(path + "/"));

function destination(root: string, name: string) {
  check(visibleGitPath(name) && !managed(name) && !name.includes("\ufffd"));
  let path = root;
  for (const part of name.split("/")) {
    path = join(path, part);
    check(!stat(path)?.isSymbolicLink());
  }
  return path;
}

// Only changes Git would consider for a PR. Never include untracked ignored files,
// symlinks, submodules, private files, arbitrary metadata or generated references.
function snapshot(root: string, parent: string, branch: string) {
  check(stat(root)?.isDirectory() && stat(join(root, ".git"))?.isFile());
  check(realpathSync(dirname(root)) === join(realpathSync(parent), ".worktrees"));
  check(realpathSync(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()) ===
    realpathSync(join(parent, ".git")));
  check(git(root, "symbolic-ref", "HEAD").trim() === "refs/heads/" + branch);
  const base = git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
  check(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(base));
  const changed = git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "HEAD", "--");
  const added = git(root, "ls-files", "--others", "--exclude-standard", "-z");
  const names = [...new Set((changed + added).split("\0").filter(name => name && !managed(name)))].sort();
  check(names.length <= 128);
  let size = 0;
  const files: File[] = names.map(path => {
    const file = destination(root, path);
    const info = stat(file);
    if (!info) return { path, contents: null };
    check(info.isFile() && info.nlink === 1);
    size += info.size;
    check(size <= 8 * 1024 * 1024);
    return { path, mode: info.mode & 0o777, contents: readFileSync(file).toString("base64") };
  });
  return { base, files };
}

function save(draft: Draft) {
  checkDraftKey();
  const { ciphertext, iv, tag } = encrypt(JSON.stringify(draft));
  check(iv && tag);
  const result = getDb().prepare(`INSERT INTO harness_coding_drafts(thread_key, session_id, payload, iv, tag)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_key) DO UPDATE SET
      payload=excluded.payload, iv=excluded.iv, tag=excluded.tag WHERE session_id=excluded.session_id`)
    .run(draft.thread, draft.session, ciphertext, iv, tag);
  check(result.changes === 1);
}

export function beginCodingDraft(thread: string, identity: SlackIdentity) {
  const row = getCodingSession(thread);
  check(identity.teamId && identity.botUserId && row?.opencode_session_id && isHarness(row.opencode_session_id));
  const repo = getRepo(row.repo_name);
  check(repo?.enabled);
  verifyOrigin(repo.dir, repo.url);
  save({ ...identity, session: row.opencode_session_id, thread, user: row.user_id, channel: row.channel_id,
    repo: row.repo_name, url: repo.url, branch: row.branch, agent: row.agent,
    revision: null, history: null, approved: false, ...snapshot(row.worktree_path, repo.dir, row.branch) });
}

function load(row: CodingSessionRow) {
  checkDraftKey();
  const record = getDb().prepare(`SELECT payload, iv, tag FROM harness_coding_drafts
    WHERE thread_key=? AND session_id=?`).get(row.thread_key, row.opencode_session_id) as
    { payload: string; iv: string; tag: string } | undefined;
  check(record?.iv && record.tag);
  const draft: Draft = JSON.parse(decrypt(record.payload, record.iv, record.tag));
  const repo = getRepo(row.repo_name);
  check(repo?.enabled && repo.url === draft.url && draft.repo === row.repo_name && draft.branch === row.branch);
  verifyOrigin(repo.dir, repo.url);
  check(draft.session === row.opencode_session_id && draft.user === row.user_id &&
    draft.channel === row.channel_id && draft.thread === row.thread_key && row.port === 0);
  const binding = bindingFor(draft.session);
  check(binding.purpose === "coding" && binding.scope === draft.channel && binding.thread === draft.thread &&
    (binding.revision ?? null) === draft.revision && (binding.history_id ?? null) === draft.history &&
    !!binding.committed === !!draft.history);
  return { draft, repo };
}

export function hasCodingDraft(thread: string) {
  return !!getDb().prepare("SELECT 1 FROM harness_coding_drafts WHERE thread_key=?").get(thread);
}

/** A local commit advances HEAD even if the push or PR request subsequently fails.
 * Keep its retry marker and the recoverable worktree at the same commit. */
export function recordCodingCommit(row: CodingSessionRow, head: string) {
  let next: Draft | undefined;
  if (hasCodingDraft(row.thread_key)) {
    const { draft, repo } = load(row);
    const current = snapshot(row.worktree_path, repo.dir, row.branch);
    check(current.base === head && !current.files.length);
    next = { ...draft, ...current, approved: true };
  }
  getDb().transaction(() => {
    const updated = getDb().prepare(`UPDATE coding_sessions SET pr_head=?, pr_block_id=NULL,
      last_activity_at=unixepoch() WHERE thread_key=? AND branch=? AND opencode_session_id IS ? AND status='active'`)
      .run(head, row.thread_key, row.branch, row.opencode_session_id);
    check(updated.changes === 1);
    if (next) save(next);
  })();
}

/** Capture before opening the acknowledgement transaction. Its history pointer and
 * encrypted draft then advance atomically or both stay at the previous revision. */
export function prepareCodingDraft(thread: string, session: string, history: string, revision: string) {
  if (!hasCodingDraft(thread)) return;
  const row = getCodingSession(thread);
  check(row && row.opencode_session_id === session && row.status !== SessionStatus.SUSPENDED);
  const { draft, repo } = load(row);
  const next = { ...draft, ...snapshot(row.worktree_path, repo.dir, row.branch), history, revision,
    agent: row.agent, approved: row.status === SessionStatus.ACTIVE };
  return () => save(next);
}

export function suspendCodingDraft(thread: string) {
  return getDb().prepare(`UPDATE coding_sessions SET status='suspended', plan_block_id=NULL, pr_block_id=NULL
    WHERE thread_key=? AND EXISTS (SELECT 1 FROM harness_coding_drafts WHERE thread_key=?)`)
    .run(thread, thread).changes === 1;
}

function restoreFiles(root: string, files: File[]) {
  for (const file of files) {
    const path = destination(root, file.path);
    const info = stat(path);
    if (info) {
      check(info.isFile() && info.nlink === 1);
      unlinkSync(path);
    }
    if (file.contents !== null) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(file.contents, "base64"), { flag: "wx", mode: 0o600 });
      chmodSync(path, file.mode! & 0o777);
    }
  }
}

export interface DraftOwner extends SlackIdentity {
  user: string;
  channel: string;
  thread: string;
}

/** Resume only on a verified, unchanged worktree or a new checkout at the saved base.
 * An interrupted local write or a later commit requires inspection, never a reset. */
export function restoreCodingDraft(owner: DraftOwner, initialize: (root: string, parent: string) => void) {
  check(draftRecoveryEnabled() && hasRole(owner.user, "developer"));
  const row = getCodingSession(owner.thread);
  check(row?.status === SessionStatus.SUSPENDED);
  const { draft, repo } = load(row);
  check(owner.teamId === draft.teamId && owner.botUserId === draft.botUserId &&
    owner.channel === draft.channel && owner.user === draft.user && draft.agent === row.agent);
  requireIdleCodingCommand(owner.thread);
  if (draft.history) {
    const db = new Database(historyPath(), { readonly: true, fileMustExist: true });
    try {
      check(db.prepare("SELECT 1 FROM conversation_records WHERE conversation_id=? AND revision=? AND scope=?")
        .get(draft.history, draft.revision, JSON.stringify(["coding", draft.channel, draft.thread])));
    } finally {
      db.close();
    }
  }
  const parent = resolve(repo.dir);
  check(stat(join(parent, ".git"))?.isDirectory());
  const worktrees = join(parent, ".worktrees");
  mkdirSync(worktrees, { recursive: true });
  check(stat(worktrees)?.isDirectory());
  const existing = dirname(resolve(row.worktree_path)) === worktrees && !!stat(row.worktree_path);
  const id = randomUUID();
  const root = existing ? row.worktree_path : join(worktrees, "recovered-" + id);
  // A retry must address the same GitHub head, even if the worktree was lost.
  if (row.pr_head) check(row.pr_head === draft.base);
  const branch = existing || row.pr_head ? draft.branch : "bot/recovered-" + id;
  let created = false;
  try {
    if (!existing) {
      check(!stat(root) && git(parent, "rev-parse", "--verify", draft.base + "^{commit}").trim() === draft.base);
      const local = row.pr_head && git(parent, "for-each-ref", "--format=%(objectname)", "refs/heads/" + branch).trim();
      if (local) {
        check(local === draft.base);
        git(parent, "worktree", "add", root, branch);
      } else {
        git(parent, "worktree", "add", "-b", branch, root, draft.base);
      }
      created = true;
      initialize(root, parent);
      restoreFiles(root, draft.files);
    }
    const current = snapshot(root, parent, branch);
    check(current.base === draft.base && isDeepStrictEqual(current.files, draft.files));
    getDb().transaction(() => {
      requireIdleCodingCommand(owner.thread);
      const activated = getDb().prepare(`UPDATE coding_sessions SET worktree_path=?, branch=?,
        status=?, last_activity_at=unixepoch() WHERE thread_key=? AND status='suspended' AND opencode_session_id=?`)
        .run(root, branch, draft.approved ? SessionStatus.ACTIVE : SessionStatus.PLANNING, owner.thread, draft.session);
      check(activated.changes === 1);
      if (!existing) save({ ...draft, branch });
    }).immediate();
    return { branch, files: draft.files.length, approved: draft.approved };
  } catch (error) {
    if (created) {
      try { git(parent, "worktree", "remove", "--force", root); } catch { /* Retain for operator inspection. */ }
    }
    throw error;
  }
}
