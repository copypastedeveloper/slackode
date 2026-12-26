import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { DB_PATH } from "./db/index.js";
import type { CodingSessionRow } from "./db/coding.js";

type Checkout = Pick<CodingSessionRow, "worktree_path" | "branch">;

function linkedCheckouts(dir: string) {
  const root = realpathSync(dir);
  const output = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd: root, encoding: "utf8", timeout: 5000,
  });
  const linked = new Map<string, string | undefined>();
  for (const record of output.split("\0\0")) {
    if (!record) continue;
    const [location, ...fields] = record.split("\0");
    if (!location.startsWith("worktree ")) throw new Error("Invalid worktree listing");
    const path = location.slice("worktree ".length);
    const branch = fields.some(f => /^(locked|prunable)( |$)/.test(f)) ? undefined :
      fields.find(f => f.startsWith("branch refs/heads/"));
    linked.set(path, branch?.slice("branch refs/heads/".length));
  }
  if (!linked.delete(root)) throw new Error("Could not identify the main checkout");
  return { root, linked };
}

function owned(root: string, row: Checkout) {
  const path = join(root, ".worktrees", basename(row.worktree_path));
  if (!row.branch.startsWith("bot/") || !lstatSync(row.worktree_path).isDirectory() || realpathSync(row.worktree_path) !== path ||
      !lstatSync(join(path, ".git")).isFile()) return;
  return path;
}

/** Require Git and the application to agree about the checkout and branch. */
export function sessionWorktree(dir: string, row: Checkout) {
  const { root, linked } = linkedCheckouts(dir);
  const path = owned(root, row);
  if (!path || linked.get(path) !== row.branch) throw new Error("Worktree ownership changed");
  return path;
}

/** Never recursively delete a directory on the strength of a stale database path. */
export function removeSessionWorktree(dir: string, row: Checkout) {
  if (!existsSync(row.worktree_path)) return;
  try {
    const path = sessionWorktree(dir, row);
    const root = realpathSync(dir);
    execFileSync("git", ["worktree", "remove", "--force", path], {
      cwd: root, encoding: "utf8", timeout: 30_000,
    });
    console.log(`[coding] Worktree removed: ${path}`);
    try { rmdirSync(join(root, ".worktrees")); } catch { /* Other drafts can still be present. */ }
  } catch {
    console.warn("[coding] Retained unverified or busy worktree for inspection:", row.worktree_path);
  }
}

/** Suspended drafts have an independent branch and pinned base. Active, unknown
 * or ambiguous worktrees still require fetch-only sync. Never repack a linked repo. */
export function syncMode(dir: string, db?: Database.Database): "pull" | "linked" | "fetch" {
  let reader: Database.Database | undefined;
  try {
    const { root, linked } = linkedCheckouts(dir);
    if (!linked.size) return "pull";
    if (!db) {
      reader = new Database(DB_PATH, { readonly: true, fileMustExist: true });
      db = reader;
    }
    const rows = db.prepare<[], Checkout>(`
      SELECT c.worktree_path, c.branch FROM coding_sessions c
      JOIN harness_coding_drafts d ON c.thread_key=d.thread_key AND c.opencode_session_id=d.session_id
      JOIN repos r ON r.name=c.repo_name AND r.enabled=1
      WHERE c.status='suspended' AND c.port=0 AND c.opencode_session_id GLOB 'harness_*'
        AND NOT EXISTS (SELECT 1 FROM harness_coding_commands x WHERE x.thread_key=c.thread_key)`);
    for (const row of rows.iterate()) {
      if (!existsSync(row.worktree_path)) continue;
      const path = owned(root, row);
      if (path && linked.get(path) === row.branch) linked.delete(path);
    }
    return linked.size ? "fetch" : "linked";
  } catch {
    return "fetch";
  } finally {
    reader?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(syncMode(process.argv[2]));
}
