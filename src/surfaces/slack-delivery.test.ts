import assert from "node:assert/strict";
import { afterEach, after, test } from "node:test";
import { WebClient } from "@slack/web-api";
import { once } from "node:events";
import { createServer } from "node:http";
import { createProgressUpdater } from "../utils/progress.js";
import { slackQuestion } from "../utils/slack-context.js";

process.env.SESSIONS_DB_PATH = ":memory:";
process.env.CONFIG_ENCRYPTION_KEY = "ad".repeat(32);
const db = await import("../sessions.js");
const { slackThreadKey, migrateSlackThreads } = await import("../db/slack-threads.js");
const { newHarnessSession, reserveHistory, markCommitted, bindingFor } = await import("../agents/runtime.js");
const { postQuestionPlaceholder, stageSlackReply, deliverSlackReply, recoverSlackReplies, startSlackReplyRecovery } =
  await import("../surfaces/slack-delivery.js");
const { SlackSurface, safePostResponse } = await import("../surfaces/slack.js");
const sql = db.getDb();
assert.equal(sql.name, ":memory:");
after(() => db.closeDb());
afterEach(() => sql.exec("DELETE FROM harness_slack_replies; DELETE FROM slack_question_posts; DELETE FROM agent_event_claims"));
const destination = { channel: "C1", placeholderTs: "12.34", threadTs: "11.23", teamId: "T1", botUserId: "UB" };
const auth = { async test() { return { ok: true, team_id: "T1", user_id: "UB" }; } };
const count = () => sql.prepare("SELECT count(*) FROM harness_slack_replies").pluck().get();
const questions = () => sql.prepare("SELECT count(*) FROM slack_question_posts").pluck().get();
const makeDue = () => sql.prepare("UPDATE harness_slack_replies SET retry_at=0").run();
function setup() {
  const threadKey = slackThreadKey(destination);
  const sessionId = newHarnessSession("qa", destination.channel, threadKey);
  db.saveSession(threadKey, sessionId, destination.channel);
  const binding = bindingFor(sessionId);
  const { target } = reserveHistory(sessionId, binding);
  markCommitted(sessionId, binding, target, "revision");
  return { ...destination, sessionId };
}

const attribution = "*Sent using* <@UAPP>";
const footer = { type: "context", block_id: "mcp_attribution_footer", elements: [{ type: "mrkdwn", text: attribution }] };

test("Slack commands ignore only a matching final MCP attribution block", () => {
  const mention = { type: "app_mention", text: `<@UB> status ${attribution}`, blocks: [footer] };
  assert.equal(slackQuestion(mention, "UB"), "status");
  assert.equal(slackQuestion({ type: "message", text: `cancel\n${attribution}`, blocks: [footer] }), "cancel");
  for (const blocks of [undefined, [{ ...footer, block_id: "other" }], [footer, { type: "section" }]]) {
    assert.equal(slackQuestion({ ...mention, blocks }, "UB"), `status ${attribution}`);
  }
  const other = "cancel *Sent using* <@UOTHER>";
  assert.equal(slackQuestion({ ...mention, text: other }, "UB"), other);
});

test("DM and mention retries run a write command once per message and installation", async () => {
  const { handleMention } = await import("../handlers/mention.js");
  const { handleDm } = await import("../handlers/dm.js");
  let profiles = 0;
  let responses = 0;
  const client = {
    users: { async info() { profiles++; return {}; } },
    conversations: { async info() { return {}; } },
    chat: { async postMessage() { responses++; return { ok: true }; } },
  };
  const send = (id = "Ev1", ts = "101.01", channel = "C1", teamId = "T1", botUserId = "UB") => {
    const args = {
      client, body: { event_id: id }, context: { teamId, botUserId },
      event: { user: "U1", channel, ts, thread_ts: "100.99", channel_type: channel === "D1" ? "im" : "channel",
        text: (channel === "D1" ? "" : `<@${botUserId}> `) + `remember --channel: private retry fixture ${attribution}`,
        blocks: [footer] },
    };
    return channel === "D1" ? handleDm(args as unknown as Parameters<typeof handleDm>[0])
      : handleMention(args as unknown as Parameters<typeof handleMention>[0]);
  };
  await Promise.all(Array.from({ length: 12 }, () => send()));
  await send("Ev1", "101.02");
  await send("Ev2", "101.01");
  assert.equal(responses, 1);
  assert.equal(profiles, 1);
  await send("Ev3", "101.03"); // identical text, new follow-up in the same thread
  await send("Ev1", "101.01", "C1", "T2");
  await send("Ev1", "101.01", "C1", "T1", "UB2");
  await Promise.all([send("Ev1", "101.01", "D1"), send("Ev1", "101.01", "D1")]);
  assert.equal(responses, 5);
  assert.equal(sql.prepare("SELECT count(*) FROM memories WHERE content='private retry fixture'").pluck().get(), 5);
  assert.equal(sql.prepare(`SELECT count(*) FROM agent_event_claims WHERE typeof(event_key)='blob'
    AND length(event_key)=32 AND typeof(message_key)='blob' AND length(message_key)=32`).pluck().get(), 5);
});

test("a lost placeholder response resumes only from a matching bot, thread and receipt across pages", async () => {
  let posts = 0;
  let metadata: unknown;
  const cursors: (string | undefined)[] = [];
  const client = {
    chat: { async postMessage(args: { metadata: unknown }) {
      metadata = args.metadata;
      posts++;
      throw new Error("response lost");
    } },
    conversations: { async replies(args: { cursor?: string; include_all_metadata: boolean }) {
      assert.ok(args.include_all_metadata);
      cursors.push(args.cursor);
      const message = { user: "UB", thread_ts: destination.threadTs, metadata, ts: "wrong" };
      if (args.cursor) return { ok: true, messages: [{ ...message, ts: destination.placeholderTs }] };
      return { ok: true, messages: [{ ...message, user: "other" }, { ...message, thread_ts: "other" },
        { ...message, metadata: { event_type: "slackode_question", event_payload: { receipt: "other" } } }],
        response_metadata: { next_cursor: "next" } };
    } },
  } as unknown as WebClient;
  const post = await postQuestionPlaceholder(client, destination);
  assert.equal(post?.ts, destination.placeholderTs);
  assert.deepEqual(cursors, [undefined, "next"]);
  assert.equal(posts, 1);
  assert.equal(questions(), 1);
  post.finish();
  assert.equal(questions(), 0);
});

test("an unconfirmed placeholder stops routing and only a verified installation may close it later", async () => {
  let metadata: unknown;
  let visible = false;
  let posts = 0;
  const edits: string[] = [];
  const client = {
    auth,
    chat: {
      async postMessage(args: { metadata: unknown }) { posts++; metadata = args.metadata; throw new Error("lost"); },
      async update(args: { ts: string; text: string }) { edits.push(args.ts + " " + args.text); return { ok: true }; },
    },
    conversations: { async replies() {
      const message = { user: "UB", thread_ts: destination.threadTs, metadata, ts: destination.placeholderTs };
      return { ok: true, messages: visible ? [message] : [] };
    } },
  } as unknown as WebClient;
  assert.equal(await postQuestionPlaceholder(client, destination), undefined);
  visible = true;
  await recoverSlackReplies(client);
  assert.equal(questions(), 1);
  sql.exec("UPDATE slack_question_posts SET retry_at=0");
  await recoverSlackReplies({ ...client, auth: { test: async () => ({ ok: true, team_id: "T2", user_id: "UB" }) } } as unknown as WebClient);
  assert.deepEqual(edits, []);
  await Promise.all([recoverSlackReplies(client), recoverSlackReplies(client)]);
  assert.equal(edits.length, 1);
  assert.match(edits[0], /^12\.34 .*interrupted/);
  assert.equal(posts, 1);
  assert.equal(questions(), 0);
});

test("the acknowledgement transaction either hands off the placeholder or rolls back the whole answer", async () => {
  for (const crash of [true, false]) {
    const target = setup();
    const edits: string[] = [];
    const client = { auth, chat: {
      async postMessage() { return { ok: true, ts: destination.placeholderTs }; },
      async update(args: { text: string }) { edits.push(args.text); return { ok: true }; },
    } } as unknown as WebClient;
    const post = await postQuestionPlaceholder(client, destination);
    assert.ok(post);
    await recoverSlackReplies(client, false);
    assert.equal(questions(), 1);
    assert.deepEqual(edits, []);
    const surface = new SlackSurface({ ...target, client, finishQuestion: post.finish });
    const commit = sql.transaction(() => {
      surface.stageReply("saved answer", { sessionId: target.sessionId, capped: false });
      if (crash) throw new Error("rollback");
    });
    if (crash) assert.throws(() => commit(), /rollback/);
    else commit();
    assert.equal(questions(), crash ? 1 : 0);
    assert.equal(count(), crash ? 0 : 1);
    await recoverSlackReplies(client);
    await recoverSlackReplies(client);
    assert.equal(edits.length, 1);
    assert.match(edits[0], crash ? /interrupted/ : /^saved answer$/);
    assert.equal(count(), 0);
    assert.equal(questions(), 0);
  }
});

test("Slack startup verifies ownership before upgrading a pending answer and edits only its original placeholder", async () => {
  const target = setup();
  stageSlackReply(target, "existing");
  // Recreate a pre-upgrade mapping. The encrypted destination already holds the raw timestamps.
  sql.prepare("UPDATE sessions SET thread_key=? WHERE session_id=?").run(target.threadTs, target.sessionId);
  sql.prepare("UPDATE harness_sessions SET thread=? WHERE session_id=?").run(target.threadTs, target.sessionId);
  const edits: unknown[] = [];
  const chat = { async update(args: { channel: string; ts: string; text: string }) {
    edits.push([args.channel, args.ts, args.text]);
    return { ok: true };
  } };
  const other = { chat, auth: { async test() { return { ok: true, team_id: "T2", user_id: "UB" }; } } } as unknown as WebClient;
  await assert.rejects(migrateSlackThreads(other), /different Slack installation/);
  assert.equal(db.getSessionId(target.threadTs), target.sessionId);
  assert.equal(count(), 1);
  assert.deepEqual(edits, []);
  const client = { auth, chat } as unknown as WebClient;
  const drain = startSlackReplyRecovery(client);
  await drain();
  await recoverSlackReplies(client);
  assert.equal(db.getSessionId(slackThreadKey(target)), target.sessionId);
  assert.equal(bindingFor(target.sessionId).legacy_thread, target.threadTs);
  assert.deepEqual(edits, [["C1", "12.34", "existing"]]);
  assert.equal(count(), 0);
});

test("a delayed Slack upgrade retries verification without adopting a new turn's live delivery", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const threadTs = "107.20010";
  const key = slackThreadKey({ ...destination, threadTs });
  db.saveSession(threadTs, "ses_before", "C1");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  const edits: string[] = [];
  const client = {
    auth: { async test() {
      if (++attempts === 1) {
        await gate;
        throw new Error("Slack unavailable");
      }
      return auth.test();
    } },
    chat: { async update(args: { text: string }) { edits.push(args.text); return { ok: true }; } },
  } as unknown as WebClient;
  const drain = startSlackReplyRecovery(client);
  const id = stageSlackReply(setup(), "live answer");
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(db.getSessionId(threadTs), "ses_before");
  assert.equal(db.getSessionId(key), undefined);
  t.mock.timers.tick(60_000);
  await drain();
  assert.equal(db.getSessionId(key), "ses_before");
  assert.deepEqual(edits, []);
  assert.equal(count(), 1);
  assert.equal(await deliverSlackReply(client, id), true);
  assert.deepEqual(edits, ["live answer"]);
  assert.equal(count(), 0);
});

test("a migrated OpenCode session keeps its files and compaction and resumes with one lookup", async t => {
  const { initOpencode } = await import("../opencode.js");
  const { rememberFiles, attachedFiles } = await import("../db/session-files.js");
  const paths: string[] = [];
  const http = createServer((req, res) => {
    paths.push(req.method + " " + req.url);
    res.writeHead(200, { "content-type": "application/json" }).end('{"id":"ses_old"}');
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => { http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  initOpencode("http://127.0.0.1:" + address.port);
  const threadTs = "1722220000.101010";
  const key = slackThreadKey({ ...destination, threadTs });
  db.saveSession(threadTs, "ses_old", destination.channel);
  db.saveSession("linear:" + threadTs, "ses_linear", "linear");
  db.setSessionCompacted(threadTs, true);
  rememberFiles("qa", threadTs, "ses_old", ["F1"]);
  assert.equal(await migrateSlackThreads({ auth } as unknown as WebClient), 1);
  assert.equal(db.getSessionId("linear:" + threadTs), "ses_linear");
  assert.equal(db.getSessionId(threadTs), undefined);
  assert.equal(db.isSessionCompacted(key), true);
  assert.deepEqual([...attachedFiles("qa", key, "ses_old")], ["F1"]);
  await assert.rejects(db.getOrCreateSession(key, "C2"), /scope mismatch/);
  assert.deepEqual(paths, []);
  assert.deepEqual(await db.getOrCreateSession(key, destination.channel), { sessionId: "ses_old", isNew: false });
  assert.deepEqual(paths, ["GET /session/ses_old"]);
});

test("a pending update is protected at rest and retried only for its own installation and original placeholder", async () => {
  const target = setup();
  const id = stageSlackReply(target, "private fixture 627");
  const row = sql.prepare("SELECT * FROM harness_slack_replies").get();
  assert.doesNotMatch(JSON.stringify(row), /private fixture/);
  const sent: unknown[] = [];
  const chat = { async update(args: { channel: string; ts: string; text: string }) {
    sent.push([args.channel, args.ts, args.text]);
    if (sent.length === 1) throw new Error("connection closed after update");
    return { ok: true };
  } };
  const client = { chat, auth } as unknown as WebClient;
  assert.equal(await deliverSlackReply(client, id), false);
  assert.equal(count(), 1);
  makeDue();
  for (const [team_id, user_id] of [["T2", "UB"], ["T1", "OTHER"]]) {
    await recoverSlackReplies({ chat, auth: { test: async () => ({ ok: true, team_id, user_id }) } } as unknown as WebClient);
  }
  assert.equal(sent.length, 1);
  await Promise.all([recoverSlackReplies(client), recoverSlackReplies(client)]);
  assert.equal(count(), 0);
  await recoverSlackReplies(client);
  assert.deepEqual(sent, Array(2).fill(["C1", "12.34", "private fixture 627"]));
});

test("session replacement, mismatched destinations and Stop cannot deliver a saved answer", async () => {
  const target = setup();
  let updates = 0;
  const client = { auth, chat: { async update() { updates++; return { ok: true }; } } } as unknown as WebClient;
  assert.throws(() => stageSlackReply({ ...target, channel: "C2" }, "foreign"), /binding changed/);
  assert.throws(() => stageSlackReply({ ...target, teamId: "T2" }, "foreign"), /binding changed/);
  assert.throws(() => stageSlackReply({ ...target, botUserId: "UB2" }, "foreign"), /binding changed/);
  const surface = new SlackSurface({ client, ...target });
  surface.stageReply("private", { sessionId: target.sessionId, capped: false });
  await surface.stopped();
  assert.equal(count(), 0);
  assert.equal(updates, 1);
  stageSlackReply(target, "stale");
  db.deleteSessionMapping(surface.threadKey);
  await recoverSlackReplies(client);
  assert.equal(updates, 1);
  assert.equal(count(), 1);
});

test("periodic retries leave a live turn alone, back off after failure and stop at the retry limit", async () => {
  const target = setup();
  const id = stageSlackReply(target, "still working");
  let edits = 0;
  const client = { auth, chat: { async update() { edits++; throw new Error("not reachable"); } } } as unknown as WebClient;
  await recoverSlackReplies(client, false);
  assert.equal(edits, 0);
  assert.equal(await deliverSlackReply(client, id), false);
  await recoverSlackReplies(client, false);
  assert.equal(edits, 1);
  for (let n = 0; n < 6; n++) {
    makeDue();
    await recoverSlackReplies(client, false);
  }
  assert.equal(edits, 4);
  assert.equal(count(), 1);
});

test("oversized plans keep every character and show buttons only after the final part", async () => {
  const rawMarkdown = "x".repeat(2799) + "🔎" + "y".repeat(900) + " final risk";
  const parts: { text: string; blocks: {type: string}[]; mrkdwn?: boolean }[] = [];
  const send = async (part: typeof parts[number]) => {
    if (part.mrkdwn !== false) throw new Error("msg_too_long");
    parts.push(part);
    return { ok: true };
  };
  const client = { chat: { update: send, postMessage: send } } as unknown as WebClient;
  await safePostResponse({ ...destination, client, rawMarkdown, actionButtons: { type: "actions", elements: [] } });
  assert.equal(parts.length, 2);
  assert.equal(parts.map(part => part.text).join(""), rawMarkdown);
  assert.ok(parts[1].text.startsWith("🔎"));
  assert.deepEqual(parts.map(part => part.blocks.map(block => block.type)), [["section"], ["section", "actions"]]);
});

test("offline Slack recovery reformats only a rejected part and retains receipts after a lost reply", async () => {
  const table = "| Key | Value |\n| --- | --- |\n| first | value |";
  stageSlackReply(setup(), [table, table.replace("first", "second"), "tail"].join("\n\n"));
  const sent: string[] = [];
  let receipt: unknown;
  const send = async (part: { text: string; mrkdwn?: boolean; metadata?: unknown }) => {
    if (part.mrkdwn !== false && part.text !== "tail") {
      throw Object.assign(new Error("Rejected by Slack"), {
        code: "slack_webapi_platform_error", data: { error: "msg_too_long" },
      });
    }
    sent.push(part.text);
    if (part.text.includes("second")) {
      receipt = part.metadata;
      throw new Error("connection closed after posting");
    }
    return { ok: true, ts: "13.88" };
  };
  const client = {
    auth, chat: { update: send, postMessage: send },
    conversations: { async replies() {
      return { ok: true, messages: [{ user: "UB", thread_ts: destination.threadTs, metadata: receipt }] };
    } },
  } as unknown as WebClient;
  await recoverSlackReplies(client);
  assert.ok(receipt);
  assert.equal(count(), 1);
  makeDue();
  await recoverSlackReplies(client);
  assert.equal(count(), 0);
  assert.deepEqual(sent, ["Key | Value\nfirst | value", "Key | Value\nsecond | value", "tail"]);
});

test("an ambiguous post is never repeated and the remaining parts wait for a matching receipt", async () => {
  const target = setup();
  const table = "| Header | Second |\n| --- | --- |\n| entry | sample |";
  const id = stageSlackReply(target, [table, table, "tail"].join("\n\n"));
  let edits = 0;
  const posts: string[] = [];
  let metadata: unknown;
  let visible = false;
  const client = {
    auth, chat: {
      async update() { edits++; return { ok: true }; },
      async postMessage(args: { text: string; metadata: object }) {
        posts.push(args.text);
        if (posts.length === 1) {
          metadata = args.metadata;
          throw new Error("unknown result");
        }
        return { ok: true, ts: "13.42" };
      },
    },
    conversations: { async replies(args: { cursor?: string; include_all_metadata: boolean }) {
      assert.ok(args.include_all_metadata);
      if (!args.cursor) return { ok: true, response_metadata: { next_cursor: "page2" },
        messages: [{ user: "wrong", thread_ts: target.threadTs, metadata }] };
      return { ok: true, messages: [{ user: "UB", thread_ts: visible ? target.threadTs : "other", metadata }] };
    } },
  } as unknown as WebClient;
  assert.equal(await deliverSlackReply(client, id), false);
  makeDue();
  await recoverSlackReplies(client);
  assert.equal(posts.length, 1);
  assert.equal(count(), 1);
  visible = true;
  makeDue();
  await recoverSlackReplies(client);
  assert.equal(edits, 1);
  assert.deepEqual(posts, ["Header | Second\nentry | sample", "tail"]);
  assert.equal(count(), 0);
});

test("the Slack SDK respects rate limits and never retries an extra post with a lost HTTP response", async t => {
  const table = "| Col | Value |\n| --- | --- |\n| a | b |";
  const id = stageSlackReply(setup(), table + "\n\n" + table);
  let edits = 0;
  let posts = 0;
  const http = createServer((req, res) => {
    req.resume();
    if (req.url === "/api/chat.update") edits++;
    else if (req.url === "/api/chat.postMessage") {
      posts++;
      if (posts === 1) return res.writeHead(429, { "retry-after": "360" }).end();
      return req.socket.destroy();
    } else if (req.url !== "/api/auth.test") return res.writeHead(400).end();
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"team_id":"T1","user_id":"UB"}');
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => { http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const client = new WebClient("fixture", { slackApiUrl: `http://127.0.0.1:${address.port}/api/`,
    retryConfig: { retries: 2, minTimeout: 10 }, rejectRateLimitedCalls: true });
  assert.equal(await deliverSlackReply(client, id), false);
  const state = () => sql.prepare("SELECT uncertain, retry_at-unixepoch() AS wait FROM harness_slack_replies")
    .get() as { uncertain: number; wait: number };
  assert.ok(state().wait >= 355);
  assert.equal(state().uncertain, 0);
  await recoverSlackReplies(client);
  assert.equal(posts, 1);
  makeDue();
  await recoverSlackReplies(client);
  assert.equal(posts, 2);
  assert.equal(edits, 1);
  assert.equal(state().uncertain, 1);
});

test("a dropped reply to an approved job post cannot trigger Slack SDK retries", async t => {
  const { reviewJobRun } = await import("../job-runner.js");
  const { Action } = await import("../constants.js");
  const jobs = await import("../db/jobs.js");
  const job = jobs.createJob({ name: "drop", createdBy: "owner", channelId: "target",
    kind: "cron", cron: "0 9 * * *", prompt: "test", nextRunAt: 1 });
  const run = jobs.startRun(job.id, job.revision);
  jobs.finishRun(run, "ok", { postMarkdown: "draft" });
  let posts = 0;
  const http = createServer((req, res) => {
    req.resume();
    if (req.url === "/api/conversations.members") {
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, members: ["owner"] }));
    }
    if (req.url !== "/api/chat.postMessage") return res.writeHead(400).end();
    posts++;
    req.socket.destroy();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => { http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const client = new WebClient("fixture", { slackApiUrl: `http://127.0.0.1:${address.port}/api/`,
    retryConfig: { retries: 2, minTimeout: 10 } });
  assert.match((await reviewJobRun(Action.JOB_POST, run, "owner", client))!, /couldn't confirm/);
  assert.equal(await reviewJobRun(Action.JOB_POST, run, "owner", client), undefined);
  assert.equal(posts, 1);
  assert.equal(jobs.getJob(job.name)?.probation_remaining, 1);
});

test("a delayed progress edit drains before final delivery and late events stay suppressed", async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const client = { chat: { async update() {
    await wait;
    order.push("progress");
  } } } as unknown as WebClient;
  const progress = createProgressUpdater(client, "C1", "12.34", 0);
  progress.update("working");
  await Promise.resolve();
  progress.update("more");
  const stopped = progress.stop().then(() => order.push("final"));
  progress.update("late");
  release();
  await stopped;
  assert.deepEqual(order, ["progress", "final"]);
});
