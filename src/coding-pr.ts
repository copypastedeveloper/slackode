import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { askQuestion } from "./agents/client.js";
import { recordCodingCommit } from "./agents/coding-drafts.js";
import { requireIdleCodingCommand } from "./agents/coding-sandbox.js";
import type { CodingSession } from "./coding-session.js";
import { BOT_MANAGED_PATHS, HOSTNAME } from "./constants.js";
import { getCodingSession, getRepo, getUserGithubPAT, hasRole, SessionStatus } from "./sessions.js";
import { sessionWorktree } from "./worktrees.js";

const execute = promisify(execFile);

async function describe(session: CodingSession, userId: string, diff: string, signal: AbortSignal) {
  if (!session.opencodeSessionId || !diff) return;
  try {
    const result = await askQuestion({
      sessionId: session.opencodeSessionId, mode: "description", abortSignal: signal,
      analytics: { userId, channelId: session.channelId, threadKey: session.threadKey },
      question: "Write a pull request description for the changes you just made. " +
        "Include a '## Summary' section explaining WHAT was changed and WHY. " +
        "Then a '## Changes' section with a bullet list of files and what was done in each. " +
        "Keep it concise. Do NOT include code snippets. Do NOT use tools — just write the description.\n\n" +
        `Diff:\n\`\`\`\n${diff.slice(0, 8000)}\n\`\`\``,
      customClient: session.client, customBaseUrl: `http://${HOSTNAME}:${session.port}`, isNewSession: false,
    });
    if (!result.failed) return result.text.trim();
  } catch {
    signal.throwIfAborted();
  }
}

/** Git owns the contents, SQLite identifies the commit eligible for retry, and
 * GitHub is authoritative about whether a draft already exists for this branch. */
export async function publishCodingPR(session: CodingSession, userId: string, title: string | undefined, signal: AbortSignal) {
  const { threadKey, branch, worktreePath: cwd } = session;
  const row = getCodingSession(threadKey)!;
  const repo = getRepo(row.repo_name);
  const user = getUserGithubPAT(userId);
  if (!user) throw new Error("Connect your GitHub account before creating a PR.");
  const git = (args: string[], env = process.env) => {
    try {
      return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd, env, encoding: "utf8", stdio: "pipe", timeout: 15_000,
      }).trim();
    } catch {
      throw new Error("Could not prepare the Git changes. Check the worktree and try again.");
    }
  };
  function verify() {
    signal.throwIfAborted();
    const active = getCodingSession(threadKey);
    const current = getRepo(row.repo_name);
    if (active?.status !== SessionStatus.ACTIVE || active.opencode_session_id !== session.opencodeSessionId ||
        active.branch !== branch || active.worktree_path !== cwd || !current?.enabled ||
        current.url !== repo?.url || current.dir !== repo.dir || !hasRole(userId, "developer") ||
        user?.token !== getUserGithubPAT(userId)?.token) {
      throw new Error("The coding session or publishing permissions changed.");
    }
    requireIdleCodingCommand(threadKey);
    sessionWorktree(current.dir, row);
    if (git(["remote", "get-url", "--push", "--all", "origin"]) !== current.url) {
      throw new Error("The push destination differs from the registered repository.");
    }
  }
  verify();
  const head = () => git(["rev-parse", "--verify", "HEAD"]);
  if (row.pr_head && row.pr_head !== head()) throw new Error("The coding branch changed outside this session.");
  git(["add", "-A"]);
  git(["reset", "-q", "HEAD", "--", ...BOT_MANAGED_PATHS]);
  const staged = git(["diff", "--cached", "--name-only", "-z"]);
  if (staged) {
    git(["commit", "-m", title || `bot: changes from coding session ${threadKey}`], {
      ...process.env, GIT_AUTHOR_NAME: user.name, GIT_AUTHOR_EMAIL: user.email,
      GIT_COMMITTER_NAME: user.name, GIT_COMMITTER_EMAIL: user.email,
    });
    recordCodingCommit(row, head());
  } else if (!row.pr_head) {
    throw new Error("No changes to commit.");
  }

  const commit = head();
  const diff = ["diff", "--no-ext-diff", "--no-textconv", commit + "^", commit];
  const changedFiles = git([...diff, "--name-only", "-z"]).split("\0").filter(Boolean);
  const diffstat = git([...diff, "--stat"]);
  const gh = async (args: string[]) => {
    verify();
    if (head() !== commit) throw new Error("The coding branch changed during publication.");
    try {
      const result = await execute("gh", ["pr", ...args], {
        cwd, env: { ...process.env, GH_TOKEN: user.token, GH_PROMPT_DISABLED: "1" }, signal, timeout: 30_000,
      });
      return result.stdout.trim();
    } catch {
      // CLI errors can contain the entire body. An uncertain create is reconciled on retry.
      throw new Error("Could not confirm the GitHub PR. Check GitHub access and retry the same command.");
    }
  };

  let existing: { url: string; headRefOid: string } | undefined;
  if (row.pr_head) {
    const result = await gh(["list", "--state", "open", "--head", branch, "--json", "url,headRefOid,isCrossRepository"]);
    existing = JSON.parse(result).find((pr: { isCrossRepository: boolean }) => !pr.isCrossRepository);
  }
  if (existing?.headRefOid !== commit) {
    verify();
    // Keep credentials out of the filesystem, remote URL, and command arguments.
    const auth = Buffer.from("x-access-token:" + user.token).toString("base64");
    try {
      await execute("git", ["-c", "core.hooksPath=/dev/null", "--config-env=http.extraHeader=PR_AUTH",
        "push", "origin", commit + ":refs/heads/" + branch], {
        cwd, env: { ...process.env, PR_AUTH: "Authorization: Basic " + auth, GIT_TERMINAL_PROMPT: "0" },
        signal, timeout: 60_000,
      });
    } catch {
      throw new Error("Push failed. The commit is saved locally. Check access and retry the same command.");
    }
  }
  if (existing) return { prUrl: existing.url, diffstat, changedFiles, created: false };

  let patch = "";
  try { patch = git(diff); } catch { /* A large diff can exceed the Git output limit. */ }
  const body = await describe(session, userId, patch, signal) ||
    `Automated coding session by <@${userId}>.\n\n**Changed files:**\n${changedFiles.map(f => "- `" + f + "`").join("\n")}\n\n**Diffstat:**\n\`\`\`\n${diffstat}\n\`\`\``;
  const prUrl = await gh(["create", "--draft", "--title", title || `[Bot] ${branch}`, "--body", body, "--head", branch]);
  if (!prUrl) throw new Error("GitHub returned no PR URL. Check GitHub and retry the same command.");
  return { prUrl, diffstat, changedFiles, created: true };
}
