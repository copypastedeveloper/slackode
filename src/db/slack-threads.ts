import type { WebClient } from "@slack/web-api";
import { getDb } from "./index.js";
import { isHarness } from "../agents/runtime.js";

export interface SlackIdentity {
  teamId: string;
  botUserId: string;
}

export interface SlackThread extends SlackIdentity {
  channel: string;
  threadTs: string;
}

// Conversational registration can include a bare client secret. Remember only
// message locations so later thread lookups can omit the entire setup exchange.
export function markSetupMessage(channel: string, ts: string) {
  getDb().prepare("INSERT OR IGNORE INTO slack_setup_messages (channel, message_ts) VALUES (?, ?)").run(channel, ts);
}

export function setupMessageIds(channel: string, timestamps: string[]): Set<string> {
  if (!timestamps.length) return new Set();
  const rows = getDb().prepare(`SELECT message_ts FROM slack_setup_messages
    WHERE channel=? AND message_ts IN (SELECT value FROM json_each(?))`)
    .pluck().all(channel, JSON.stringify(timestamps)) as string[];
  return new Set(rows);
}

/** Slack timestamps are unique within a channel. Keep the opaque key out of Slack API calls. */
export function slackThreadKey({ teamId, botUserId, channel, threadTs }: SlackThread): string {
  const fields = [teamId, botUserId, channel, threadTs];
  if (fields.some(value => typeof value !== "string" || !value.trim())) throw new Error("Incomplete Slack thread");
  return "slack:" + JSON.stringify(fields);
}

export function parseSlackThreadKey(key: string): SlackThread | undefined {
  if (!key.startsWith("slack:")) return;
  const [teamId, botUserId, channel, threadTs] = JSON.parse(key.slice(6));
  const thread = { teamId, botUserId, channel, threadTs };
  if (slackThreadKey(thread) !== key) throw new Error("Invalid Slack thread key");
  return thread;
}

/** Stop and Keep Waiting must refer to a placeholder in the clicking installation. */
export function matchesSlackControl(key: string, channel: string | undefined, identity: SlackIdentity): boolean {
  try {
    const thread = parseSlackThreadKey(key);
    return !!thread && thread.channel === channel && thread.teamId === identity.teamId &&
      thread.botUserId === identity.botUserId;
  } catch {
    return false;
  }
}

export async function slackIdentity(client: WebClient, teamId?: string, botUserId?: string): Promise<SlackIdentity> {
  if (teamId && botUserId) return { teamId, botUserId };
  const auth = await client.auth.test();
  if (!auth.ok || !auth.team_id || !auth.user_id ||
      (teamId && teamId !== auth.team_id) || (botUserId && botUserId !== auth.user_id)) {
    throw new Error("Slack installation identity unavailable");
  }
  return { teamId: auth.team_id, botUserId: auth.user_id };
}

export class UnresolvedSlackThread extends Error {}

/** A legacy state directory belongs to one installation. Verify the configured
 * bot at startup, never let an incoming event choose who inherits an old
 * transcript. Existing conversation IDs stay intact. */
export async function migrateSlackThreads(client: WebClient) {
  const db = getDb();
  const legacy = db.prepare(`SELECT s.thread_key, s.session_id, s.channel_id, h.scope
    FROM sessions s LEFT JOIN harness_sessions h ON h.session_id=s.session_id AND h.purpose='qa'
    WHERE s.thread_key GLOB '[0-9]*.[0-9]*'`);
  if (!legacy.get()) return 0;
  const identity = await slackIdentity(client);
  return db.transaction(() => {
    const conflict = db.prepare(`SELECT 1 FROM (
      SELECT team_id, bot_user_id FROM harness_slack_replies
      UNION ALL SELECT team_id, bot_user_id FROM slack_question_posts)
      WHERE team_id <> ? OR bot_user_id <> ? LIMIT 1`).get(identity.teamId, identity.botUserId);
    if (conflict) throw new Error("Pending replies belong to a different Slack installation");
    const move = db.prepare(`UPDATE sessions SET thread_key=?, channel_id=? WHERE thread_key=? AND session_id=?`);
    const bind = db.prepare(`UPDATE harness_sessions SET thread=?, legacy_thread=thread
      WHERE session_id=? AND thread=? AND scope=? AND purpose='qa' AND legacy_thread IS NULL`);
    const recordedChannels = db.prepare("SELECT DISTINCT channel_id FROM turns WHERE session_id=? AND thread_key=? LIMIT 2").pluck();
    const moveTurns = db.prepare(`UPDATE turns SET thread_key=? WHERE thread_key=? AND channel_id=? AND session_id=?`);
    const exists = db.prepare("SELECT 1 FROM sessions WHERE thread_key=?");
    const rows = legacy.all() as {
      thread_key: string; session_id: string; channel_id: string | null; scope: string | null;
    }[];
    let changed = 0;
    for (const { thread_key: threadTs, session_id: session, channel_id, scope } of rows) {
      if (!/^\d+\.\d+$/.test(threadTs)) continue;
      const seen = recordedChannels.all(session, threadTs) as string[];
      const channel = channel_id ?? scope ?? seen[0];
      // Leave ambiguous conversations intact for investigation. Never infer
      // which channel owns them from the next person to send a message.
      if (!channel || seen.some(value => value !== channel)) continue;
      const key = slackThreadKey({ ...identity, channel, threadTs });
      if (exists.get(key)) continue;
      if (isHarness(session) && !bind.run(key, session, threadTs, channel).changes) {
        continue;
      }
      changed += move.run(key, channel, threadTs, session).changes;
      moveTurns.run(key, threadTs, channel, session);
    }
    return changed;
  }).immediate();
}
