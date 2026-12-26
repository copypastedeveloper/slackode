import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { exclusions } from "./commands.js";

const exec = promisify(execFile);
const readOperations = ["log", "hotspots", "changes", "diff", "blame"];
const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--ignore-submodules=all"];
const omit = exclusions.flatMap(pattern => [
  ":(top,glob,icase,exclude)**/" + pattern, ":(top,glob,icase,exclude)**/" + pattern + "/**",
]);
// The same directory-component globs also filter Git's output. Compile them once
// because counting recent changes can touch thousands of paths in a single call.
const hidden = exclusions.map(pattern => new RegExp("(?:^|/)" +
  pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("\\*", "[^/]*") + "(?:/|$)", "i"));

export function gitTool(worktree: boolean) {
  return {
    name: "git",
    description: "Read local Git history, never deployment state. log lists commits. hotspots counts files in the last 100 non-merge commits. " +
      "changes lists a commit's file counts. diff shows its patch for one path. blame gives authorship by line for one path. " +
      (worktree ? "worktree lists pending changes or shows the tracked diff for one path in the primary worktree only. " : "") +
      "Use a relative path, optional commit SHA (default HEAD), 1-based offset and limit.",
    schema: {
      type: "object", required: ["operation"], additionalProperties: false,
      properties: {
        operation: { type: "string", enum: worktree ? [...readOperations, "worktree"] : readOperations },
        repo: { type: "string", description: "Enabled repository name. Defaults to current checkout." },
        path: { type: "string" }, commit: { type: "string" },
        offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 120 },
      },
    },
  };
}

// Only managed checkout roots are eligible. Never let Git walk up into a parent repository.
export function hasGit(root: string) {
  const entry = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  return !!entry && (entry.isDirectory() || entry.isFile());
}

export function visibleGitPath(path: string) {
  if (!path || path.length > 4096 || path.startsWith(":") || /[\\\x00-\x1f\x7f]/.test(path)) return false;
  return path.split("/").every(part => part && part !== "." && part !== "..") &&
    !hidden.some(pattern => pattern.test(path));
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid or unavailable repository history query");
}

function localGit(root: string, signal: AbortSignal) {
  check(hasGit(root));
  const cwd = realpathSync(root);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  // No user shell, credentials, remotes, pager, optional index refresh or configured diff programs.
  return async (...argv: string[]) => {
    deadline.throwIfAborted();
    const { stdout } = await exec("git", [
      "--no-pager", "--no-optional-locks", "--no-replace-objects",
      "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false",
      ...argv,
    ], {
      cwd, signal: deadline, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
      env: {
        PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_ATTR_NOSYSTEM: "1",
        GIT_DIR: join(cwd, ".git"), GIT_WORK_TREE: cwd,
      },
    });
    return stdout;
  };
}

type Git = ReturnType<typeof localGit>;

async function resolveCommit(git: Git, commit: unknown) {
  check(commit === undefined || (typeof commit === "string" && /^(?:HEAD|[0-9a-f]{7,64})$/i.test(commit)));
  const head = (await git("rev-parse", "--verify", "HEAD^{commit}")).trim();
  check(objectId.test(head));
  if (!commit || commit.toUpperCase() === "HEAD") return head;
  const sha = (await git("rev-parse", "--verify", commit + "^{commit}")).trim();
  check(objectId.test(sha) && sha.startsWith(commit.toLowerCase()));
  await git("merge-base", "--is-ancestor", sha, head);
  return sha;
}

function paths(path?: string) {
  return ["--", ...(path ? [":(top,literal)" + path] : []), ...omit];
}

async function regularFile(git: Git, sha: string, path: string) {
  const entry = await git("ls-tree", "-z", sha, "--", ":(top,literal)" + path);
  if (!entry) return false;
  check(/^100(?:644|755) blob /.test(entry) && entry.split("\t")[1] === path + "\0");
  return true;
}

function page<T>(items: T[], start: number, limit: number) {
  const rows = items.slice(start - 1, start - 1 + limit);
  while (rows.length && Buffer.byteLength(JSON.stringify(rows)) > 24_000) rows.pop();
  return { rows, ...(start - 1 + rows.length < items.length ? { nextOffset: start + rows.length } : {}) };
}

async function hotspots(git: Git, sha: string, path?: string) {
  const names = await git("log", "--format=", "--name-only", "-z", "--no-merges", "--max-count=100",
    ...diffOptions, sha, ...paths(path));
  const counts = new Map<string, number>();
  for (const file of names.split("\0")) {
    if (visibleGitPath(file)) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b))
    .map(([file, commits]) => ({ file, commits }));
}

async function log(git: Git, range: string, path: string | undefined, start: number, limit: number) {
  const fields = (await git("log", "--format=%H%x00%cs%x00%an%x00%s", "-z", "--no-show-signature",
    "--no-decorate", "--skip=" + (start - 1), "--max-count=" + (limit + 1), ...diffOptions, range, ...paths(path))).split("\0");
  const commits = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    commits.push({ sha: fields[i], date: fields[i + 1], author: fields[i + 2].slice(0, 96), subject: fields[i + 3].slice(0, 300) });
  }
  const result = page(commits, 1, limit);
  return { rows: result.rows, ...(result.nextOffset ? { nextOffset: start + result.rows.length } : {}) };
}

async function changes(git: Git, revisions: string[], path?: string) {
  const data = await git("diff-tree", "-r", "--root", "--no-commit-id", "--numstat", "-z", ...diffOptions,
    ...revisions, ...paths(path));
  return data.split("\0").flatMap(row => {
    const [added, removed, file, extra] = row.split("\t");
    return extra === undefined && visibleGitPath(file) ? [{ file, added, removed }] : [];
  });
}

async function blame(git: Git, sha: string, path: string, start: number, limit: number) {
  check(await regularFile(git, sha, path));
  const result = await git("blame", "--line-porcelain", "--no-textconv", "-L", start + ",+" + (limit + 1), sha, "--", path);
  const rows = [];
  let commit = "", author = "", subject = "";
  for (const line of result.split("\n")) {
    if (/^[0-9a-f]{40,64} /.test(line)) commit = line.split(" ")[0];
    if (line.startsWith("author ")) author = line.slice(7, 103);
    if (line.startsWith("summary ")) subject = line.slice(8, 308);
    if (line.startsWith("\t")) rows.push({ line: start + rows.length, commit, author, subject });
  }
  const resultPage = page(rows, 1, limit);
  return { rows: resultPage.rows, ...(resultPage.nextOffset ? { nextOffset: start + resultPage.rows.length } : {}) };
}

/** The caller binds the root and approval state. Model values never select a program, flag or ref. */
export async function queryGit(root: string, args: Record<string, unknown>, signal: AbortSignal, worktree = false) {
  check(Object.keys(args).every(key => ["operation", "path", "commit", "offset", "limit"].includes(key)));
  const { operation, commit, offset = 1, limit = operation === "log" || operation === "hotspots" ? 10 : 60 } = args;
  check(typeof operation === "string" && (readOperations.includes(operation) || (worktree && operation === "worktree")));
  check(typeof offset === "number" && Number.isInteger(offset) && offset > 0 && offset <= 1_000_000);
  check(typeof limit === "number" && Number.isInteger(limit) && limit > 0 && limit <= 120);
  const path = args.path;
  check(path === undefined || (typeof path === "string" && visibleGitPath(path)));
  const git = localGit(root, signal);
  const sha = await resolveCommit(git, commit);
  if (operation === "log") return { sha, ...await log(git, sha, path, offset, limit) };
  if (operation === "hotspots") return { sha, ...page(await hotspots(git, sha, path), offset, limit) };
  if (operation === "blame") {
    check(path);
    return { sha, ...await blame(git, sha, path, offset, limit) };
  }
  if (operation === "worktree") {
    check(commit === undefined);
    // Inspecting uncommitted changes can otherwise run repository-configured clean filters.
    const config = await git("config", "--name-only", "--list", "-z");
    check(!config.split("\0").some(key => /^filter\..+\.(clean|process)$/i.test(key)));
    if (!path) {
      const status = await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all",
        "--no-renames", ...paths());
      return { sha, ...page(status.split("\0").filter(line => visibleGitPath(line.slice(3))), offset, limit) };
    }
    check(await regularFile(git, sha, path));
    const full = join(realpathSync(root), path);
    const current = lstatSync(full, { throwIfNoEntry: false });
    check(!current || (current.isFile() && realpathSync(full) === full));
  }
  const parent = (await git("rev-list", "-1", "--parents", sha)).trim().split(" ")[1];
  const range = parent ? [parent, sha] : [sha];
  if (operation === "changes") return { sha, ...page(await changes(git, range, path), offset, limit) };
  check(path);
  if (operation === "diff") {
    const present = await regularFile(git, sha, path);
    const existed = parent && await regularFile(git, parent, path);
    check(present || existed);
  }
  const patch = await git(...(operation === "worktree" ? ["diff", sha] :
    ["diff-tree", "-r", "--root", "--no-commit-id", ...range]), "-p", ...diffOptions, ...paths(path));
  const lines = patch.trimEnd().split("\n").filter(Boolean).map(line => line.length > 1500 ? line.slice(0, 1500) + "…" : line);
  return { sha, ...page(lines, offset, limit) };
}

/** Give context generation concrete evidence even when Bash is unavailable.
 * A rewritten branch or invalid checkpoint calls for a full refresh. */
export async function contextHistory(root: string, head: string, previous?: string | null) {
  check(objectId.test(head));
  const git = localGit(root, AbortSignal.timeout(15_000));
  const base = previous && objectId.test(previous) &&
    await git("merge-base", "--is-ancestor", previous, head).then(() => true, () => false) ? previous : undefined;
  const commits = await log(git, base ? base + ".." + head : head, undefined, 1, base ? 60 : 10);
  const logText = commits.rows.map(r => r.sha.slice(0, 12) + " " + r.subject).join("\n");
  const files = page(base ? await changes(git, [base, head]) : [], 1, 120);
  const mostChanged = await hotspots(git, head);
  return {
    incremental: !!base,
    log: logText + (commits.nextOffset ? "\n[additional commits omitted]" : ""),
    diffstat: files.rows.map(row => "+" + row.added + " -" + row.removed + " " + row.file).join("\n")
      + (files.nextOffset ? "\n[additional files omitted]" : ""),
    top: mostChanged.slice(0, 10).map(r => r.commits + " " + r.file).join("\n") || "(no visible changes)",
  };
}
