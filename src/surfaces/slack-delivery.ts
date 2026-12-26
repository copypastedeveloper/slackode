import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ErrorCode, WebClient } from "@slack/web-api";
import { decrypt, encrypt } from "../crypto.js";
import { getDb } from "../db/index.js";
import { migrateSlackThreads, slackThreadKey, type SlackThread } from "../db/slack-threads.js";
import { formatResponse, plainSlackParts, type SlackMessagePayload } from "../utils/formatting.js";

interface Destination extends SlackThread {
  placeholderTs: string;
  sessionId: string;
}

interface Payload extends Destination {
  id: string;
  parts: SlackMessagePayload[];
}

interface Row {
  id: string;
  team_id: string;
  bot_user_id: string;
  channel_id: string;
  placeholder_ts: string;
  payload: string;
  iv: string;
  tag: string;
  next_part: number;
  uncertain: number;
}

function stillBound(target: Destination): boolean {
  return !!getDb().prepare(`SELECT 1 FROM sessions s JOIN harness_sessions h ON h.session_id = s.session_id
    WHERE s.thread_key = ? AND s.channel_id = ? AND s.session_id = ?
    AND h.scope = s.channel_id AND h.thread = s.thread_key AND h.committed = 1 AND h.purpose = 'qa'`)
    .get(slackThreadKey(target), target.channel, target.sessionId);
}

function encode(target: Destination, id: string, parts: SlackMessagePayload[]) {
  if (!parts.length) throw new Error("Empty Slack response");
  return encrypt(JSON.stringify({ ...target, id, parts }));
}

/** Called synchronously in the history acknowledgement transaction. No external calls. */
export function stageSlackReply(target: Destination, markdown: string) {
  if (!stillBound(target)) throw new Error("Slack session binding changed");
  const id = randomUUID();
  const { ciphertext, iv, tag } = encode(target, id, formatResponse(markdown));
  getDb().prepare(`INSERT INTO harness_slack_replies
    (id, team_id, bot_user_id, channel_id, placeholder_ts, payload, iv, tag) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, target.teamId, target.botUserId, target.channel, target.placeholderTs, ciphertext, iv, tag);
  return id;
}

export function discardSlackReply(id: string) {
  getDb().prepare("DELETE FROM harness_slack_replies WHERE id = ?").run(id);
}

const eventType = "slackode_reply_part";
const questionEventType = "slackode_question";
const active = new Set<string>();

// Bolt's shared WebClient retries POST requests on transport errors. A lost
// response to a new post must not cause the SDK to publish a duplicate.
const deliveryClients = new WeakMap<WebClient, WebClient>();
export function forDelivery(client: WebClient) {
  if (!(client instanceof WebClient)) return client;
  const known = deliveryClients.get(client);
  if (known) return known;
  const isolated = new WebClient(client.token, {
    slackApiUrl: client.slackApiUrl, retryConfig: { retries: 0 }, timeout: 20_000,
    rejectRateLimitedCalls: true, attachOriginalToWebAPIRequestError: false,
  });
  deliveryClients.set(client, isolated);
  return isolated;
}

function rateLimitDelay(error: unknown): number {
  const e = error as { code?: unknown; retryAfter?: unknown } | null;
  return e?.code === ErrorCode.RateLimitedError && typeof e.retryAfter === "number"
    ? Math.max(1, Math.ceil(e.retryAfter)) : 0;
}

/** An interrupted post may have succeeded remotely. Only positive evidence advances it. */
async function findReceipt(client: WebClient, target: SlackThread, type: string, receipt: string) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.conversations.replies({
      channel: target.channel, ts: target.threadTs, include_all_metadata: true, cursor,
    });
    if (!page.ok) return;
    const match = page.messages?.find(message => {
      const metadata = message.metadata as { event_type?: string; event_payload?: { receipt?: string } } | undefined;
      return message.user === target.botUserId && message.thread_ts === target.threadTs &&
        metadata?.event_type === type && metadata.event_payload?.receipt === receipt;
    });
    if (match) return match;
    cursor = page.response_metadata?.next_cursor;
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
  } while (cursor);
}

function deferQuestion(id: string, error?: unknown) {
  getDb().prepare(`UPDATE slack_question_posts SET failures=failures+1,
    retry_at=unixepoch()+max(?, CASE failures WHEN 0 THEN 60 WHEN 1 THEN 300 ELSE 900 END)
    WHERE id=?`).run(rateLimitDelay(error), id);
}

/** Do not repeat a possibly accepted post. Only a verified timestamp permits inference. */
export async function postQuestionPlaceholder(client: WebClient, target: SlackThread) {
  client = forDelivery(client);
  const id = randomUUID();
  const { teamId, botUserId, channel, threadTs } = target;
  getDb().prepare(`INSERT INTO slack_question_posts(id,team_id,bot_user_id,channel_id,thread_ts)
    VALUES (?,?,?,?,?)`).run(id, teamId, botUserId, channel, threadTs);
  const finish = () => { getDb().prepare("DELETE FROM slack_question_posts WHERE id=?").run(id); };
  let ts: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await client.chat.postMessage({
        channel, thread_ts: threadTs, text: "_Looking into this..._",
        metadata: { event_type: questionEventType, event_payload: { receipt: id } },
      });
      if (!response.ts || response.ok === false) throw new Error("Unconfirmed Slack placeholder");
      ts = response.ts;
    } catch (error) {
      const delay = rateLimitDelay(error);
      if (delay) {
        // A 429 explicitly rejected this post. An ambiguous transport failure did not.
        if (!attempt && delay <= 60) {
          await sleep(delay * 1000);
          continue;
        }
        finish();
        console.warn("[slack] Question placeholder rate limited");
        return;
      }
      try {
        ts = (await findReceipt(client, target, questionEventType, id))?.ts;
      } catch (lookupError) {
        deferQuestion(id, lookupError);
        return;
      }
    }
    break;
  }
  if (!ts) {
    deferQuestion(id);
    return;
  }
  const accepted = getDb().prepare(`UPDATE slack_question_posts SET placeholder_ts=?
    WHERE id=? AND retry_at IS NULL`).run(ts, id);
  if (accepted.changes !== 1) return;
  return { ts, finish };
}

interface QuestionPost extends SlackThread {
  id: string;
  ts: string | null;
}

/** Do not replay interrupted model or tool calls. A committed Harness answer
 * replaces this record with its own delivery in the acknowledgement transaction. */
async function markInterrupted(client: WebClient, row: QuestionPost) {
  // Another sweep may have delivered or deferred this row while we waited for auth.
  if (active.has(row.id) || !getDb().prepare(`SELECT 1 FROM slack_question_posts
    WHERE id=? AND retry_at <= unixepoch() AND failures < 4`).get(row.id)) return;
  active.add(row.id);
  try {
    const ts = row.ts ?? (await findReceipt(client, row, questionEventType, row.id))?.ts;
    if (!ts) return deferQuestion(row.id);
    const result = await client.chat.update({
      channel: row.channel, ts, blocks: [],
      text: "_I was interrupted before I could confirm an answer. Check any requested changes before sending your question again._",
    });
    if (!result.ok) throw new Error("Unconfirmed Slack update");
    getDb().prepare("DELETE FROM slack_question_posts WHERE id=?").run(row.id);
  } catch (error) {
    deferQuestion(row.id, error);
  } finally {
    active.delete(row.id);
  }
}

/** Only an explicit rejection proves Slack did not publish a new message. */
export function messageTooLong(error: unknown) {
  const e = error as { code?: unknown; data?: { error?: unknown } } | null;
  return (e?.code === ErrorCode.PlatformError && e.data?.error === "msg_too_long") ||
    (error instanceof Error && error.message === "msg_too_long");
}

function saveParts(data: Payload, index: number, parts: SlackMessagePayload[]) {
  const { ciphertext, iv, tag } = encode(data, data.id, parts);
  const change = getDb().prepare(`UPDATE harness_slack_replies SET payload=?, iv=?, tag=?, uncertain=0
    WHERE id=? AND next_part=?`).run(ciphertext, iv, tag, data.id, index);
  if (!change.changes) throw new Error("Pending reply changed");
  data.parts = parts;
}

type Shorten = (replace: (markdown: string) => void) => Promise<string | undefined>;

/** Updates can repeat on the exact placeholder. Never blindly repeat an additional post. */
export async function deliverSlackReply(client: WebClient, id: string, shorten?: Shorten): Promise<boolean> {
  if (active.has(id)) return false;
  active.add(id);
  try {
    client = forDelivery(client);
    const row = getDb().prepare("SELECT * FROM harness_slack_replies WHERE id = ?").get(id) as Row | undefined;
    if (!row) return true;
    const data = JSON.parse(decrypt(row.payload, row.iv, row.tag)) as Payload;
    if (data.id !== id || data.teamId !== row.team_id || data.botUserId !== row.bot_user_id ||
        data.channel !== row.channel_id || data.placeholderTs !== row.placeholder_ts || !stillBound(data)) {
      throw new Error("Slack reply destination changed");
    }
    const { channel, threadTs, placeholderTs } = data;
    for (let i = row.next_part; i < data.parts.length; i++) {
      const part = data.parts[i];
      if (!stillBound(data)) throw new Error("Slack session changed");
      if (i === 0) {
        try {
          const result = await client.chat.update({ ...part, channel, ts: placeholderTs });
          if (!result.ok) throw new Error("Slack placeholder was not confirmed");
        } catch (err) {
          if (!messageTooLong(err)) throw err;
          // Live Q&A can shorten once in the same transaction as the new
          // history revision. Recovery must use the already committed answer.
          const shorter = await shorten?.(markdown => saveParts(data, i, formatResponse(markdown)));
          shorten = undefined;
          if (data.parts[i] === part) {
            saveParts(data, i, shorter ? formatResponse(shorter) : [...plainSlackParts(part), ...data.parts.slice(1)]);
          }
          i--;
          continue;
        }
      } else if (row.uncertain && i === row.next_part) {
        if (!await findReceipt(client, data, eventType, data.id + "." + i)) throw new Error("Additional Slack post unconfirmed");
      } else {
        const claim = getDb().prepare(`UPDATE harness_slack_replies SET uncertain=1
          WHERE id=? AND next_part=? AND uncertain=0`).run(id, i);
        if (!claim.changes) return false;
        try {
          const result = await client.chat.postMessage({
            ...part, channel, thread_ts: threadTs,
            metadata: { event_type: eventType, event_payload: { receipt: id + "." + i } },
          });
          if (!result.ok || !result.ts) throw new Error("Additional Slack post unconfirmed");
        } catch (err) {
          if (messageTooLong(err)) {
            // Keep confirmed receipts stable and persist the replacement before sending it.
            saveParts(data, i, [...data.parts.slice(0, i), ...plainSlackParts(part), ...data.parts.slice(i + 1)]);
            i--;
            continue;
          }
          if (rateLimitDelay(err)) getDb().prepare("UPDATE harness_slack_replies SET uncertain=0 WHERE id=?").run(id);
          throw err;
        }
      }
      if (i + 1 === data.parts.length) {
        discardSlackReply(id);
      } else {
        const advanced = getDb().prepare(`UPDATE harness_slack_replies SET next_part=?, uncertain=0
          WHERE id=? AND next_part=?`).run(i + 1, id, i);
        if (!advanced.changes) return false;
      }
    }
    return true;
  } catch (err) {
    // SDK failures can contain request headers and message contents.
    getDb().prepare(`UPDATE harness_slack_replies SET failures=failures+1,
      retry_at=unixepoch()+max(?, CASE failures WHEN 0 THEN 60 WHEN 1 THEN 300 ELSE 900 END)
      WHERE id=?`).run(rateLimitDelay(err), id);
    console.warn("[harness] Slack reply still pending", id);
    return false;
  } finally {
    active.delete(id);
  }
}

function adoptInterruptedReplies() {
  getDb().prepare("UPDATE harness_slack_replies SET retry_at=0 WHERE retry_at IS NULL").run();
  getDb().prepare("UPDATE slack_question_posts SET retry_at=0 WHERE retry_at IS NULL").run();
}

/** Recovery has no model or tool callbacks. Verify the installation before any delivery. */
export async function recoverSlackReplies(client: WebClient, startup = true) {
  if (startup) adoptInterruptedReplies();
  const pending = getDb().prepare(`SELECT id, team_id, bot_user_id FROM harness_slack_replies
    WHERE retry_at <= unixepoch() AND failures < 4
    ORDER BY created_at, rowid`).all() as Pick<Row, "id" | "team_id" | "bot_user_id">[];
  const interrupted = getDb().prepare(`SELECT id, team_id AS teamId, bot_user_id AS botUserId,
    channel_id AS channel, thread_ts AS threadTs, placeholder_ts AS ts FROM slack_question_posts
    WHERE retry_at <= unixepoch() AND failures < 4 ORDER BY rowid`).all() as QuestionPost[];
  if (!pending.length && !interrupted.length) return;
  const delivery = forDelivery(client);
  const identity = await delivery.auth.test();
  if (!identity.ok || !identity.team_id || !identity.user_id) throw new Error("Slack identity unavailable");
  for (const row of pending) {
    if (row.team_id === identity.team_id && row.bot_user_id === identity.user_id) {
      await deliverSlackReply(client, row.id);
    } else {
      // Do not poll a different installation again until the next startup.
      getDb().prepare("UPDATE harness_slack_replies SET retry_at=NULL WHERE id=?").run(row.id);
    }
  }
  for (const row of interrupted) {
    if (row.teamId === identity.team_id && row.botUserId === identity.user_id) {
      await markInterrupted(delivery, row);
    } else {
      getDb().prepare("UPDATE slack_question_posts SET retry_at=NULL WHERE id=?").run(row.id);
    }
  }
}

/** One retry loop per app. An unavailable Slack API must not stall bot startup. */
export function startSlackReplyRecovery(client: WebClient) {
  // Capture interrupted replies synchronously. While auth.test is pending,
  // new deliveries belong to live turns and legacy threads stay locked.
  adoptInterruptedReplies();
  let migrated = false;
  let running: Promise<void> | undefined;
  async function recover() {
    if (!migrated) {
      await migrateSlackThreads(forDelivery(client));
      migrated = true;
    }
    await recoverSlackReplies(client, false);
  }
  function tick() {
    running ??= recover()
      .catch(() => console.warn(migrated ? "[harness] Slack recovery unavailable" :
        "[sessions] Could not verify legacy Slack history. Check installation ownership. Retrying in one minute."))
      .finally(() => { running = undefined; });
  }
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
