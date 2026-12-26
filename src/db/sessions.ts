import { getDb } from "./index.js";
import { createSession, sessionExists } from "../opencode.js";
import { bindingFor, isHarness, newHarnessSession, runtimeFor } from "../agents/runtime.js";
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

/**
 * Drop the thread→session mapping so the next question in the thread gets a
 * fresh OpenCode session. Used when a session is wedged (accepts prompts but
 * never starts a turn) — the mapping is the only recovery lever we have.
 */
export function deleteSessionMapping(threadKey: string): void {
  getDb().prepare("DELETE FROM sessions WHERE thread_key = ?").run(threadKey);
}

/**
 * Get an existing session or create a new one.
 * Returns isNew so the caller can include full context in the first message.
 */
export async function getOrCreateSession(
  threadKey: string,
  channelId?: string,
): Promise<{ sessionId: string; isNew: boolean }> {
  const slack = parseSlackThreadKey(threadKey);
  const row = getDb().prepare("SELECT session_id, channel_id FROM sessions WHERE thread_key = ?")
    .get(threadKey) as { session_id: string; channel_id: string | null } | undefined;
  if ((slack && slack.channel !== channelId) || (row?.channel_id && row.channel_id !== channelId)) {
    throw new Error("Session scope mismatch");
  }
  const existing = row?.session_id;
  if (slack && !existing && getDb().prepare(`SELECT 1 FROM sessions WHERE thread_key = ?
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
  if (!existing && channelId && runtimeFor(channelId, "qa") === "harness") {
    return getDb().transaction(() => {
      const sessionId = newHarnessSession("qa", channelId, threadKey);
      saveSession(threadKey, sessionId, channelId);
      return { sessionId, isNew: true };
    })();
  }
  if (existing) {
    if (await sessionExists(existing)) {
      return { sessionId: existing, isNew: false };
    }
    console.warn(`[sessions] Session ${existing} for thread ${threadKey} no longer exists in OpenCode; starting a fresh one.`);
  }

  const sessionId = await createSession(`Slack thread: ${slack?.threadTs ?? threadKey}`);
  saveSession(threadKey, sessionId, channelId);

  return { sessionId, isNew: true };
}
