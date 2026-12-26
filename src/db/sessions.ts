import { getDb } from "./index.js";
import { bindingFor, isHarness, newHarnessSession } from "../agents/runtime.js";
import { parseSlackThreadKey, UnresolvedSlackThread } from "./slack-threads.js";

export function getSessionId(threadKey: string): string | undefined {
  const row = getDb()
    .prepare("SELECT session_id FROM sessions WHERE thread_key = ?")
    .get(threadKey) as { session_id: string } | undefined;
  return row?.session_id;
}

export function saveSession(threadKey: string, sessionId: string, channelId?: string): void {
  getDb()
    .prepare(
      "INSERT OR REPLACE INTO sessions (thread_key, session_id, channel_id) VALUES (?, ?, ?)"
    )
    .run(threadKey, sessionId, channelId ?? null);
}

export function isSessionCompacted(threadKey: string): boolean {
  const row = getDb()
    .prepare("SELECT compacted FROM sessions WHERE thread_key = ?")
    .get(threadKey) as { compacted: number } | undefined;
  return row?.compacted === 1;
}

export function setSessionCompacted(threadKey: string, compacted: boolean): void {
  getDb()
    .prepare("UPDATE sessions SET compacted = ? WHERE thread_key = ?")
    .run(compacted ? 1 : 0, threadKey);
}

export function deleteSessionMapping(threadKey: string): void {
  getDb().prepare("DELETE FROM sessions WHERE thread_key = ?").run(threadKey);
}

/** Reserve a session in the same transaction as an incoming event. */
export function ensureSession(threadKey: string, channelId: string) {
  const db = getDb();
  const slack = parseSlackThreadKey(threadKey);
  const row = db.prepare("SELECT session_id, channel_id FROM sessions WHERE thread_key = ?")
    .get(threadKey) as { session_id: string; channel_id: string | null } | undefined;
  if ((slack && slack.channel !== channelId) || (row?.channel_id && row.channel_id !== channelId)) {
    throw new Error("Session scope mismatch");
  }
  const existing = row?.session_id;
  if (slack && !existing && db.prepare(`SELECT 1 FROM sessions WHERE thread_key = ?
    AND (channel_id IS NULL OR channel_id = ?)`).get(slack.threadTs, slack.channel)) {
    throw new UnresolvedSlackThread("Legacy Slack thread needs a verified installation and channel");
  }
  if (existing && isHarness(existing)) {
    const binding = bindingFor(existing);
    if (binding.scope !== channelId || binding.thread !== threadKey || binding.purpose !== "qa") {
      throw new Error("Harness session scope mismatch");
    }
    return { sessionId: existing, isNew: !binding.committed };
  }

  if (existing) {
    // Archive only a recognized legacy mapping. A damaged Harness transcript
    // or an unknown scope must never silently become a fresh conversation.
    if (!existing.startsWith("ses_") || row?.channel_id !== channelId) {
      throw new Error("Unrecognized session binding");
    }
  }
  const sessionId = newHarnessSession("qa", channelId, threadKey);
  if (existing) {
    db.prepare(`INSERT INTO archived_sessions (thread_key, session_id, channel_id, compacted, attached_files, replacement_id)
      SELECT thread_key, session_id, channel_id, compacted, attached_files, ? FROM sessions WHERE thread_key = ?`)
      .run(sessionId, threadKey);
  }
  saveSession(threadKey, sessionId, channelId);
  return { sessionId, isNew: true };
}

export async function getOrCreateSession(threadKey: string, channelId: string) {
  return getDb().transaction(ensureSession).immediate(threadKey, channelId);
}
