import { getDb } from "./index.js";

// ── Coding session statuses ──

export const SessionStatus = {
  STARTING: "starting",
  PLANNING: "planning",
  AWAITING_APPROVAL: "awaiting_approval",
  ACTIVE: "active",
  SUSPENDED: "suspended",
} as const;

export type SessionStatusType = (typeof SessionStatus)[keyof typeof SessionStatus];

/** All statuses that represent a "live" session (not destroyed). */
export const LIVE_STATUSES = [
  SessionStatus.STARTING,
  SessionStatus.PLANNING,
  SessionStatus.AWAITING_APPROVAL,
  SessionStatus.ACTIVE,
] as const;

/** Statuses that should be reaped after idle timeout. */
export const REAPABLE_STATUSES = [
  SessionStatus.ACTIVE,
  SessionStatus.PLANNING,
  SessionStatus.AWAITING_APPROVAL,
] as const;

// ── Coding sessions ──

export interface CodingSessionRow {
  thread_key: string;
  user_id: string;
  channel_id: string;
  repo_name: string;
  branch: string;
  worktree_path: string;
  port: number;
  agent: string;
  opencode_session_id: string | null;
  pr_head: string | null;
  status: string;
  created_at: number;
  last_activity_at: number;
}

export function getCodingSession(threadKey: string): CodingSessionRow | undefined {
  return getDb()
    .prepare("SELECT * FROM coding_sessions WHERE thread_key = ?")
    .get(threadKey) as CodingSessionRow | undefined;
}

export function getAllCodingSessions(): CodingSessionRow[] {
  return getDb()
    .prepare("SELECT * FROM coding_sessions ORDER BY created_at DESC")
    .all() as CodingSessionRow[];
}

export function getActiveCodingSessions(): CodingSessionRow[] {
  return getDb()
    .prepare(`SELECT * FROM coding_sessions WHERE status IN (${LIVE_STATUSES.map((s) => `'${s}'`).join(",")}) ORDER BY created_at DESC`)
    .all() as CodingSessionRow[];
}

export function saveCodingSession(opts: {
  threadKey: string;
  userId: string;
  channelId: string;
  repoName: string;
  branch: string;
  worktreePath: string;
  port: number;
  agent?: string;
}): void {
  getDb()
    .prepare(`
      INSERT INTO coding_sessions (thread_key, user_id, channel_id, repo_name, branch, worktree_path, port, agent, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting')
    `)
    .run(opts.threadKey, opts.userId, opts.channelId, opts.repoName, opts.branch, opts.worktreePath, opts.port, opts.agent ?? "code");
}

export function updateCodingSessionAgent(threadKey: string, agent: string): void {
  getDb()
    .prepare("UPDATE coding_sessions SET agent = ?, plan_block_id = NULL, pr_block_id = NULL, last_activity_at = unixepoch() WHERE thread_key = ?")
    .run(agent, threadKey);
}

export function updateCodingSessionStatus(threadKey: string, status: string): void {
  getDb()
    .prepare("UPDATE coding_sessions SET status = ?, plan_block_id = NULL, pr_block_id = NULL, last_activity_at = unixepoch() WHERE thread_key = ?")
    .run(status, threadKey);
}

export function updateCodingSessionOpencode(threadKey: string, sessionId: string): void {
  getDb()
    .prepare("UPDATE coding_sessions SET opencode_session_id = ?, plan_block_id = NULL, pr_block_id = NULL, attached_files = '[]', last_activity_at = unixepoch() WHERE thread_key = ?")
    .run(sessionId, threadKey);
}

/** Bind only the plan that was actually posted for the current conversation. */
export function offerCodingPlan(thread: string, channel: string, sessionId: string, agent: string, blockId: string): boolean {
  return getDb().prepare(`UPDATE coding_sessions
    SET status='awaiting_approval', plan_block_id=?, last_activity_at=unixepoch()
    WHERE thread_key=? AND channel_id=? AND opencode_session_id=? AND agent=? AND status='planning'`)
    .run(blockId, thread, channel, sessionId, agent).changes === 1;
}

/** Consume the exact Slack block once, before any asynchronous side effects. */
export function decideCodingPlan(thread: string, channel: string, blockId: string, decision: "approve" | "revise" | "cancel") {
  if (!blockId) return false;
  const status = decision === "approve" ? SessionStatus.ACTIVE :
    decision === "revise" ? SessionStatus.PLANNING : SessionStatus.AWAITING_APPROVAL;
  return getDb().prepare(`UPDATE coding_sessions SET status=?, plan_block_id=NULL, last_activity_at=unixepoch()
    WHERE thread_key=? AND channel_id=? AND status='awaiting_approval' AND plan_block_id=?`)
    .run(status, thread, channel, blockId).changes === 1;
}

/** PR and Done share one offer. Old buttons expire on a new turn or suspension. */
export function offerCodingPR(thread: string, channel: string, sessionId: string, block: string) {
  return getDb().prepare(`UPDATE coding_sessions SET pr_block_id=?
    WHERE thread_key=? AND channel_id=? AND opencode_session_id=? AND status='active'`)
    .run(block, thread, channel, sessionId).changes === 1;
}

export function claimCodingPR(thread: string, channel: string, block: string) {
  return !!block && getDb().prepare(`UPDATE coding_sessions SET pr_block_id=NULL
    WHERE thread_key=? AND channel_id=? AND pr_block_id=? AND status='active'`)
    .run(thread, channel, block).changes === 1;
}

export function touchCodingSession(threadKey: string): void {
  getDb()
    .prepare("UPDATE coding_sessions SET last_activity_at = unixepoch(), pr_block_id = NULL WHERE thread_key = ?")
    .run(threadKey);
}

export function deleteCodingSession(threadKey: string): boolean {
  const result = getDb()
    .prepare("DELETE FROM coding_sessions WHERE thread_key = ?")
    .run(threadKey);
  return result.changes > 0;
}

export function getIdleCodingSessions(maxIdleSeconds: number): CodingSessionRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM coding_sessions WHERE status IN (${REAPABLE_STATUSES.map((s) => `'${s}'`).join(",")}) AND (unixepoch() - last_activity_at) > ?`
    )
    .all(maxIdleSeconds) as CodingSessionRow[];
}
