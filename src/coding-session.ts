import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  getCodingSession, saveCodingSession, updateCodingSessionStatus,
  bindCodingSession, touchCodingSession, deleteCodingSession,
  getActiveCodingSessions, getIdleCodingSessions, getEnabledRepos,
  getRepo, SessionStatus, LIVE_STATUSES,
} from "./sessions.js";
import {
  BOT_MANAGED_PATHS, INTERNAL_AGENT_NAMES, INTERNAL_AGENT_PREFIX,
} from "./constants.js";
import { otherRepositories, resolveRepoForChannel } from "./repo-manager.js";
import { seedReferences } from "./context-gen.js";
import { cleanRepoConfig } from "./repo-config.js";
import { askQuestion, type AskResult, type ProgressCallback } from "./agents/client.js";
import type { ConversationContext } from "./conversation-context.js";
import type { ConvertedFile } from "./attachments.js";
import { bindingFor, newHarnessSession } from "./agents/runtime.js";
import { repoAgents } from "./agents/guidance.js";
import { beginCodingDraft, checkDraftKey, draftRecoveryEnabled, restoreCodingDraft, suspendCodingDraft,
  type DraftOwner } from "./agents/coding-drafts.js";
import type { SlackIdentity } from "./db/slack-threads.js";
import { reconcileCodingCommand } from "./agents/coding-sandbox.js";
import { removeSessionWorktree } from "./worktrees.js";
import { publishCodingPR } from "./coding-pr.js";

const MAX_CODING_SESSIONS = parseInt(process.env.MAX_CODING_SESSIONS ?? "10", 10);
const IDLE_TIMEOUT_SECONDS = 30 * 60; // 30 minutes
const REAPER_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const sessionAbortControllers = new Map<string, AbortController>(); // threadKey -> abort controller
const busy = new WeakMap<AbortController, "turn" | "pr">();

async function withCodingSession<T>(
  thread: string, action: "turn" | "pr", run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = sessionAbortControllers.get(thread);
  if (!controller || controller.signal.aborted) throw new Error("Session aborted");
  if (busy.has(controller)) throw new Error("A coding turn or PR is already in progress. Try again when it finishes.");
  busy.set(controller, action);
  try {
    touchCodingSession(thread);
    return await run(controller.signal);
  } finally {
    busy.delete(controller);
  }
}

/**
 * Active coding session info returned to callers.
 */
export interface CodingSession {
  threadKey: string;
  userId: string;
  channelId: string;
  repoName: string;
  branch: string;
  worktreePath: string;
  agent: string;
  status: string;
  sessionId: string;
}

/**
 * Check if a thread has an active coding session.
 */
export function getActiveCodingSession(threadKey: string): CodingSession | undefined {
  const row = getCodingSession(threadKey);
  if (!row || !LIVE_STATUSES.some(status => status === row.status)) return undefined;

  if (!row.session_id || !sessionAbortControllers.has(threadKey)) return undefined;

  return {
    threadKey: row.thread_key,
    userId: row.user_id,
    channelId: row.channel_id,
    repoName: row.repo_name,
    branch: row.branch,
    worktreePath: row.worktree_path,
    agent: row.agent,
    status: row.status,
    sessionId: row.session_id,
  };
}

/**
 * Reserve an isolated worktree before starting a planning session.
 */
export async function createCodingSession(
  threadKey: string,
  userId: string,
  channelId: string,
  agent: string = "code",
  description?: string,
  repoNameOverride?: string,
  installation?: SlackIdentity,
): Promise<CodingSession> {
  await reconcileCodingCommand(threadKey);
  if (getCodingSession(threadKey)) throw new Error("A coding session already exists for this thread.");
  if (draftRecoveryEnabled()) {
    checkDraftKey();
    if (!installation?.teamId || !installation.botUserId) throw new Error("Slack installation unavailable");
  }
  // Check session limit
  const active = getActiveCodingSessions();
  if (active.length >= MAX_CODING_SESSIONS) {
    throw new Error(
      `Maximum coding sessions reached (${MAX_CODING_SESSIONS}). ` +
      `Use \`done\` or \`cancel\` in an existing coding thread to free up a slot.`
    );
  }

  // Resolve repo: use override if provided, otherwise resolve from channel
  let repoRow;
  if (repoNameOverride) {
    repoRow = getRepo(repoNameOverride);
    if (!repoRow || !repoRow.enabled) {
      throw new Error(`Repository '${repoNameOverride}' not found or disabled.`);
    }
  } else {
    const repoInfo = resolveRepoForChannel(channelId);
    if (!repoInfo) {
      throw new Error("No repository configured for this channel. Use `repo add` first.");
    }
    repoRow = getRepo(repoInfo.name);
    if (!repoRow) {
      throw new Error(`Repository '${repoInfo.name}' not found.`);
    }
  }

  const repoDir = repoRow.dir;

  // Create worktree
  const shortTs = threadKey.replace(".", "-");
  const slug = description
    ? description
        .replace(/<([^|>]+)\|([^>]+)>/g, "$2")  // Slack links: <url|label> → label
        .replace(/<[^>]+>/g, "")                 // Remaining Slack markup
        .replace(/https?:\/\/\S+/gi, "")         // URLs
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .trim()
        .replace(/\s+/g, "-")
        .slice(0, 40)
        .replace(/-$/, "")
    : shortTs;
  const candidate = `bot/${slug}-${shortTs.slice(-6)}`;
  const worktreeDir = path.join(repoDir, ".worktrees", shortTs);

  // Reserve only a fresh direct child of the checkout's own worktree directory.
  if (path.basename(worktreeDir) !== shortTs || shortTs === "." || shortTs === ".." ||
      lstatSync(path.dirname(worktreeDir), { throwIfNoEntry: false })?.isSymbolicLink() ||
      lstatSync(worktreeDir, { throwIfNoEntry: false })) {
    throw new Error("The coding worktree location is unavailable.");
  }
  mkdirSync(path.dirname(worktreeDir), { recursive: true });

  // Fetch latest from origin before creating worktree
  try {
    execFileSync("git", ["fetch", "origin"], {
      cwd: repoDir,
      encoding: "utf-8",
      env: process.env,
      timeout: 60_000,
    });
  } catch (err) {
    console.warn(`[coding] git fetch failed for ${repoDir}:`, err);
  }

  // Determine the default branch to base from
  const defaultBranch = getDefaultBranch(repoDir);

  // A retry can have the same description and timestamp. Preserve old local
  // commits and remote PR branches even when their worktree has been removed.
  const taken = execFileSync("git", [
    "for-each-ref", "--count=1", "--format=%(refname)", "refs/heads/" + candidate, "refs/remotes/origin/" + candidate,
  ], { cwd: repoDir, encoding: "utf8", timeout: 5000 }).trim();
  const branch = taken ? candidate + "-" + randomUUID().slice(0, 8) : candidate;
  // Persist the intended checkout before Git creates it. Startup can identify
  // an interrupted provision without sweeping every directory under .worktrees.
  saveCodingSession({ threadKey, userId, channelId, repoName: repoRow.name, branch,
    worktreePath: worktreeDir, agent });
  let created = false;
  try {
    execFileSync("git", ["worktree", "add", "-b", branch, worktreeDir, `origin/${defaultBranch}`],
      { cwd: repoDir, encoding: "utf8", timeout: 30_000 });
    created = true;
    console.log(`[coding] Worktree created: ${worktreeDir} (branch: ${branch})`);
    initializeWorktree(worktreeDir, repoDir);
  } catch (err) {
    if (created) removeSessionWorktree(repoDir, { worktree_path: worktreeDir, branch });
    deleteCodingSession(threadKey);
    throw err;
  }

  const id = newHarnessSession("coding", channelId, threadKey);
  bindCodingSession(threadKey, id);
  sessionAbortControllers.set(threadKey, new AbortController());
  updateCodingSessionStatus(threadKey, SessionStatus.PLANNING);
  if (draftRecoveryEnabled()) {
    try {
      beginCodingDraft(threadKey, installation!);
    } catch {
      await destroyCodingSession(threadKey);
      throw new Error("Could not initialize encrypted coding recovery.");
    }
  }
  return getActiveCodingSession(threadKey)!;
}

export async function askCodingQuestion(opts: {
  session: CodingSession;
  question: string;
  ctx: ConversationContext;
  onProgress?: ProgressCallback;
  files?: ConvertedFile[];
}): Promise<AskResult> {
  return withCodingSession(opts.session.threadKey, "turn", signal => runCodingTurn(opts, signal));
}

async function runCodingTurn(opts: Parameters<typeof askCodingQuestion>[0], signal: AbortSignal) {
  const { session, question, ctx, onProgress, files } = opts;

  const sessionId = session.sessionId;
  const isPlanning = session.status !== SessionStatus.ACTIVE;
  const live = getCodingSession(session.threadKey);
  if (!live || live.session_id !== sessionId || live.worktree_path !== session.worktreePath ||
      live.status !== session.status || ![SessionStatus.PLANNING, SessionStatus.ACTIVE].some(s => s === live.status)) {
    throw new Error("Coding session is no longer in the requested phase");
  }

  return askQuestion({
    sessionId,
    question,
    onProgress,
    files,
    agent: session.agent,
    mode: isPlanning ? "planning" : "code",
    repo: {
      name: session.repoName, dir: session.worktreePath, isDefault: true,
      otherRepos: otherRepositories(session.repoName),
    },
    analytics: {
      userId: ctx.requester.id, channelId: session.channelId, channelName: ctx.place.name, threadKey: session.threadKey,
    },
    ctx,
    isNewSession: !bindingFor(sessionId).committed,
    abortSignal: signal,
  });
}

/**
 * Abort the worker turn and remove the owned worktree.
 */
export async function destroyCodingSession(threadKey: string): Promise<void> {
  const controller = sessionAbortControllers.get(threadKey);
  if (controller && busy.get(controller) === "pr") throw new Error("A PR is in progress. Wait for it to finish.");
  const row = getCodingSession(threadKey);
  if (!row) return;

  controller?.abort();
  sessionAbortControllers.delete(threadKey);
  const repoDir = getRepo(row.repo_name)?.dir ?? path.dirname(path.dirname(row.worktree_path));
  removeSessionWorktree(repoDir, row);
  deleteCodingSession(threadKey);
  console.log(`[coding] Session destroyed: ${threadKey}`);
}

/**
 * Get the diff summary for a coding session's worktree.
 */
export function getCodingSessionDiff(threadKey: string): {
  diffstat: string;
  changedFiles: string[];
} | null {
  const row = getCodingSession(threadKey);
  if (!row) return null;

  try {
    const paths = [".", ...BOT_MANAGED_PATHS.map(name => ":(exclude)" + name)];
    const git = (...args: string[]) => execFileSync("git", [...args, "--", ...paths], {
      cwd: row.worktree_path, encoding: "utf8", timeout: 10_000,
    });
    const tracked = git("diff", "--name-only", "-z", "HEAD").split("\0").filter(Boolean);
    const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
    const stats = [git("diff", "--stat", "HEAD").trim()];
    if (untracked.length) stats.push(`${untracked.length} new file${untracked.length === 1 ? "" : "s"}`);
    return {
      diffstat: stats.filter(Boolean).join("\n"),
      changedFiles: [...tracked, ...untracked],
    };
  } catch (err) {
    console.error(`[coding] Failed to get diff for ${threadKey}:`, err);
    return null;
  }
}

/** A typed command and a button must never publish the same worktree concurrently. */
export async function createCodingSessionPR(threadKey: string, title?: string, requester?: string) {
  const session = getActiveCodingSession(threadKey);
  if (!session) throw new Error("Coding session not found.");
  if (session.status !== SessionStatus.ACTIVE) throw new Error("Approve the current plan before creating a PR.");
  return withCodingSession(threadKey, "pr", signal => publishCodingPR(session, requester ?? session.userId, title, signal));
}

/**
 * Start the idle session reaper. Call once at startup.
 * Returns the interval handle for cleanup.
 */
export function startSessionReaper(): ReturnType<typeof setInterval> {
  return setInterval(async () => {
    const idle = getIdleCodingSessions(IDLE_TIMEOUT_SECONDS);
    for (const session of idle) {
      console.log(`[coding] Reaping idle session: ${session.thread_key} (idle ${Math.round((Date.now() / 1000 - session.last_activity_at) / 60)} min)`);
      try {
        await destroyCodingSession(session.thread_key);
      } catch (err) {
        console.error(`[coding] Failed to reap session ${session.thread_key}:`, err);
      }
    }
  }, REAPER_INTERVAL_MS);
}

/**
 * Suspend recoverable drafts and tear down other active sessions for shutdown.
 */
export async function destroyAllCodingSessions(): Promise<void> {
  const sessions = getActiveCodingSessions();
  for (const session of sessions) {
    try {
      if (suspendForRestart(session.thread_key)) continue;
      await destroyCodingSession(session.thread_key);
    } catch (err) {
      console.error(`[coding] Failed to destroy session ${session.thread_key}:`, err);
    }
  }
}

function suspendForRestart(thread: string) {
  if (!suspendCodingDraft(thread)) return false;
  sessionAbortControllers.get(thread)?.abort();
  sessionAbortControllers.delete(thread);
  return true;
}

/** Only the explicit owner command can attach a recovered writer. */
export async function resumeCodingSession(owner: DraftOwner) {
  const row = getCodingSession(owner.thread);
  if (row?.status !== SessionStatus.SUSPENDED || row.user_id !== owner.user || row.channel_id !== owner.channel) {
    throw new Error("No matching suspended session");
  }
  await reconcileCodingCommand(owner.thread);
  if (getActiveCodingSessions().length >= MAX_CODING_SESSIONS || sessionAbortControllers.has(owner.thread)) {
    throw new Error("No coding session slot available");
  }
  const result = restoreCodingDraft(owner, initializeWorktree);
  sessionAbortControllers.set(owner.thread, new AbortController());
  return result;
}

/**
 * Clean up orphaned worktrees and stale DB entries on startup.
 */
export function cleanupOrphanedSessions(): void {
  const sessions = getActiveCodingSessions();
  for (const session of sessions) {
    if (suspendForRestart(session.thread_key)) continue;
    console.log(`[coding] Cleaning up orphaned session: ${session.thread_key}`);
    const repoRow = getRepo(session.repo_name);
    const repoDir = repoRow?.dir ?? path.dirname(path.dirname(session.worktree_path));

    removeSessionWorktree(repoDir, session);
    deleteCodingSession(session.thread_key);
  }

  // Prune worktrees on all repos
  for (const repo of getEnabledRepos()) {
    try {
      execFileSync("git", ["worktree", "prune"], {
        cwd: repo.dir, encoding: "utf-8", timeout: 10_000,
      });
    } catch {
      // Best effort
    }
  }
}

export interface AgentInfo {
  name: string;
  builtIn: boolean;
  description?: string;
}

export async function listCodingAgents(threadKey: string): Promise<AgentInfo[]> {
  const session = getActiveCodingSession(threadKey);
  if (!session) return [];

  return repoAgents(session.worktreePath)
    .filter(a => !INTERNAL_AGENT_NAMES.has(a.name) && !a.name.startsWith(INTERNAL_AGENT_PREFIX))
    .map(({ name, description }) => ({ name, description, builtIn: false }));
}

// ── Internal helpers ──

function getDefaultBranch(repoDir: string): string {
  try {
    const ref = execFileSync(
      "git", ["symbolic-ref", "refs/remotes/origin/HEAD"],
      { cwd: repoDir, encoding: "utf-8", timeout: 5_000 },
    ).trim();
    return ref.replace("refs/remotes/origin/", "");
  } catch {
    // Fallback: try common names
    try {
      execFileSync("git", ["rev-parse", "--verify", "origin/main"], {
        cwd: repoDir, encoding: "utf-8", timeout: 5_000,
      });
      return "main";
    } catch {
      return "master";
    }
  }
}

function initializeWorktree(dir: string, repoDir: string) {
  cleanRepoConfig(dir, "coding");
  seedReferences(repoDir, dir);
}
