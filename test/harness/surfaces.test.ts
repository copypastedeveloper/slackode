import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import {
  tmp, repo, db, ctx, names, steps, requests, closeIdleWorkers, slackThreadKey,
  migrateSlackThreads, askQuestion, askForShorterResponse, newHarnessSession, bindingFor,
  runTurn, stopThread,
} from "./fixture.js";

test("linked threads stay in the same conversation or a verified member's DM", async () => {
  const { processIncoming } = await import("../../src/handlers/shared.js");
  const reads: string[] = [];
  const members: string[] = [];
  const client = {
    users: { async info() { return { user: { name: "Tester" } }; } },
    conversations: {
      async info({ channel }: { channel: string }) { return { channel: { name: channel } }; },
      async members({ channel }: { channel: string }) {
        members.push(channel);
        if (channel === "CERROR") throw new Error("no access");
        return { ok: true, members: channel === "CSOURCE" ? ["U1"] : ["other"] };
      },
      async replies({ channel }: { channel: string }) {
        reads.push(channel);
        return { messages: [{ user: "U2", text: "sensitive-text-" + channel, ts: "1.0" }] };
      },
    },
    chat: { async postMessage() { return { ok: true, ts: "2.0" }; }, async update() { return { ok: true }; } },
  } as unknown as Parameters<typeof processIncoming>[0]["client"];
  const link = (id: string) => `<https://test.slack.com/archives/${id}/p1741234567000001>`;
  const ask = async (channelId: string, channelType: "dm" | "channel", userId: string) => {
    steps.push("done");
    await processIncoming({ client, channelId, channelType, userId, files: [], threadTs: "1.0", eventTs: "1.0",
      isThread: false, botUserId: "UB", teamId: "T1", text: "Read " + ["CSOURCE", "COTHER", "CERROR"].map(link).join(" ") });
    return JSON.stringify(requests.at(-1)!.messages);
  };
  assert.doesNotMatch(await ask("CPUBLIC", "channel", "U1"), /sensitive-text/);
  assert.match(await ask("CSOURCE", "channel", "U1"), /sensitive-text-CSOURCE/);
  assert.deepEqual(members, []);
  const dm = await ask("D1", "dm", "U1");
  assert.match(dm, /sensitive-text-CSOURCE/);
  assert.doesNotMatch(dm, /sensitive-text-COTHER|sensitive-text-CERROR/);
  assert.doesNotMatch(await ask("D2", "dm", "U3"), /sensitive-text/);
  assert.deepEqual(reads, ["CSOURCE", "CSOURCE"]);
  assert.deepEqual(members, ["CSOURCE", "COTHER", "CERROR", "CSOURCE", "COTHER", "CERROR"]);
});

test("Harness DM memories and Slack channel knowledge cannot cross conversations", async () => {
  const { memoryCalls, accessFor } = await import("../../src/agents/mcp.js");
  const { handleMemoryCommand } = await import("../../src/handlers/memory-commands.js");
  const { handleKnowledgeCommand } = await import("../../src/handlers/knowledge-commands.js");
  const { sessionId } = await db.getOrCreateSession("dm-memory", "D9");
  const opts = { sessionId, question: "Check memory", repo,
    ctx: { ...ctx, place: { ...ctx.place, id: "D9", kind: "dm" } } };
  const access = accessFor(bindingFor(sessionId), opts, "qa");
  for (const scope of ["repo", "global"]) assert.deepEqual(memoryCalls(access, "save_memory", { scope }), []);
  assert.deepEqual(memoryCalls(access, "save_memory", { scope: "channel", scope_key: "D8" }), []);
  assert.deepEqual(memoryCalls(access, "save_memory", { scope: "channel" }), [{ scope: "channel", scope_key: "D9" }]);
  const id = db.addMemory("private-memory", "channel", "D9", null, "agent");
  assert.match((await handleMemoryCommand(`forget: ${id}`, "C1", "U1"))!, /not found/);
  assert.match((await handleMemoryCommand("memories", "D9", "U1"))!, /private-memory/);
  steps.push({ tool: "knowledge_recall_memories", args: {} }, "Done");
  await askQuestion({ ...opts, isNewSession: true });
  const save = requests.at(-1)!.tools!.find(t => t.function.name === "knowledge_save_memory");
  assert.deepEqual((save?.function.parameters?.properties?.scope as { enum: string[] }).enum, ["channel"]);
  assert.match(JSON.stringify(requests.at(-1)!.messages), /private-memory/);
  const run = (command: string, channel = "C1") => handleKnowledgeCommand(command, channel, "U1");
  await run("knowledge add --channel Only here: private-article", "D9");
  const article = db.getKnowledgeByTitle("Only here", "channel", "D9")!.id;
  assert.doesNotMatch((await run("knowledge list"))!, /Only here/);
  for (const ref of [`#${article}`, "Only here"]) {
    assert.match((await run("knowledge view " + ref))!, /not found/);
    assert.match((await run("knowledge view " + ref, "D9"))!, /private-article/);
  }
  await run("knowledge add --global Only here: public-article");
  assert.match((await run("knowledge view Only here"))!, /public-article/);
  assert.equal(db.getKnowledgeById(article)?.content, "private-article");
});

test("Slack uses scoped stdio memory, streams tool activity, retains an image and shortens without tools", async () => {
  const { sessionId } = await db.getOrCreateSession("chat", "room");
  steps.push({ tool: "knowledge_recall_memories", args: { scope: "repo", scope_key: "other" } },
    { tool: "knowledge_recall_memories", args: {} }, "Remembered", "Short");
  const progress: string[] = [];
  const result = await askQuestion({
    sessionId, ctx, repo, question: "Check memory", isNewSession: true,
    onProgress: p => progress.push(p),
    files: [{ mime: "image/png", filename: "pixel.png", sizeBytes: 68,
      dataUri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfkAAAAASUVORK5CYII=" }],
  });
  assert.equal(result.text, "Remembered");
  const first = requests.at(-3)!;
  assert.ok(names(first).includes("scheduler_create_scheduled_job"));
  assert.ok(names(first).includes("knowledge_save_memory"));
  assert.ok(!names(first).includes("write_file"));
  assert.ok(progress.some(p => p.includes("knowledge_recall_memories")));
  assert.match(JSON.stringify(requests.at(-2)), /outside the permitted scope/);
  assert.match(JSON.stringify(requests.at(-1)), /allowed-memory/);
  assert.doesNotMatch(JSON.stringify(requests), /foreign-memory/);
  await closeIdleWorkers();
  assert.equal(await askForShorterResponse({ sessionId }), "Short");
  for (const request of [first, requests.at(-1)!]) {
    const prompt = JSON.stringify(request.messages);
    assert.match(prompt, /pixel\.png.*data:image\/png;base64/);
    assert.equal(prompt.match(/pixel\.png/g)?.length, 1);
  }
  assert.deepEqual(names(requests.at(-1)!), []);
});

test("Slack upgrade resumes acknowledged history only for the same installation, channel and timestamp", async () => {
  const { SlackSurface } = await import("../../src/surfaces/slack.js");
  const { rememberFiles, attachedFiles } = await import("../../src/db/session-files.js");
  const { schedulerArgs } = await import("../../src/agents/mcp.js");
  const threadTs = "1712345678.900001";
  const original = { channel: "room", threadTs, teamId: "T1", botUserId: "UB" };
  const legacy = await db.getOrCreateSession(threadTs, original.channel);
  steps.push("Original evidence 83912");
  const previous = await askQuestion({ sessionId: legacy.sessionId, question: "Private question 9318",
    isNewSession: true, repo, ctx, analytics: { userId: "U123", threadKey: threadTs, channelId: original.channel } });
  assert.equal(previous.text, "Original evidence 83912");
  rememberFiles("qa", threadTs, legacy.sessionId, ["file-original"]);
  await closeIdleWorkers();
  const edits: string[] = [];
  const client = {
    auth: { async test() { return { ok: true, team_id: original.teamId, user_id: original.botUserId }; } },
    chat: { async update(msg: { text: string; blocks?: unknown[] }) {
      if (msg.blocks) edits.push(msg.text);
      return { ok: true };
    } },
  } as unknown as ConstructorParameters<typeof SlackSurface>[0]["client"];
  assert.equal(await migrateSlackThreads(client), 1);
  assert.equal(await migrateSlackThreads(client), 0);
  const key = slackThreadKey(original);
  assert.equal(db.getSessionId(key), legacy.sessionId);
  assert.equal(db.getSessionId(threadTs), undefined);
  assert.equal(bindingFor(legacy.sessionId).legacy_thread, threadTs);
  assert.ok(attachedFiles("qa", key, legacy.sessionId).has("file-original"));
  const ids = new Set<string>();
  const runKeys = new Set<string>();
  for (const who of [{ teamId: "T2" }, { botUserId: "UB2" }, { channel: "room2" }, {}]) {
    const target = { ...original, ...who };
    const surface = new SlackSurface({ ...target, client, placeholderTs: "1712345678.900002" });
    runKeys.add(surface.runKey);
    const answer = "Visible " + ids.size;
    steps.push(answer);
    assert.equal(await runTurn(surface, { question: "Repeat", context: {
      ...ctx, place: { ...ctx.place, id: target.channel }, threadId: threadTs,
    } }), "answered");
    const id = db.getSessionId(surface.threadKey)!;
    ids.add(id);
    const same = surface.threadKey === key;
    assert.equal(id === legacy.sessionId, same);
    const messages = JSON.stringify(requests.at(-1)!.messages);
    assert.equal(messages.includes("Original evidence 83912"), same);
    assert.equal(messages.includes("Private question 9318"), same);
    assert.equal(attachedFiles("qa", surface.threadKey, id).has("file-original"), same);
    assert.equal(edits.at(-1), answer);
    const access = { ...bindingFor(id), requester: "U123", surface: "slack", tools: [], scheduler: true, memoryWrite: false };
    assert.equal(schedulerArgs(access, "create_scheduled_job", { channel_id: target.channel }).thread_ts, threadTs);
  }
  assert.equal(ids.size, 4);
  assert.equal(runKeys.size, 4);
  assert.equal(db.getDb().prepare("SELECT count(*) FROM turns WHERE thread_key=? AND session_id=?")
    .pluck().get(key, legacy.sessionId), 2);
});

test("Slack retries an oversized answer in the same Harness thread without calling tools a second time", async () => {
  const { SlackSurface } = await import("../../src/surfaces/slack.js");
  const updates: { channel: string; ts: string; text: string; blocks?: unknown[] }[] = [];
  const client = { chat: {
    async update(message: (typeof updates)[number]) {
      updates.push(message);
      if (message.blocks && message.text.includes("oversized fixture")) throw new Error("msg_too_long");
      return { ok: true };
    },
    async postMessage() { assert.fail("Unexpected extra Slack post"); },
  } };
  const threadTs = "slack-retry";
  const surface = new SlackSurface({
    channel: "room", threadTs, placeholderTs: "placeholder", userId: "U123", teamId: "T1", botUserId: "UB",
    client: client as unknown as ConstructorParameters<typeof SlackSurface>[0]["client"],
  });
  const start = requests.length;
  steps.push("oversized fixture", "Shortened reply");
  assert.equal(await runTurn(surface, { context: ctx, question: "Summarize" }), "answered");
  assert.match(db.getSessionId(surface.threadKey)!, /^harness_/);
  assert.equal(requests.length, start + 2);
  assert.match(JSON.stringify(requests.at(-1)!.messages), /oversized fixture/);
  assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /direct answer.*citations/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages.at(-1)), /files changed/);
  assert.deepEqual(names(requests.at(-1)!), []);
  assert.ok(updates.every(m => m.channel === "room" && m.ts === "placeholder"));
  assert.equal(updates.filter(m => m.blocks && m.text.includes("Shortened reply")).length, 1);
  assert.deepEqual(db.getDb().prepare("SELECT activity, input_tokens FROM turns WHERE thread_key=? ORDER BY id")
    .all(surface.threadKey), [{ activity: "qa", input_tokens: 12 }, { activity: "shorten", input_tokens: 12 }]);
  assert.equal(db.getDb().prepare("SELECT count(*) FROM harness_slack_replies").pluck().get(), 0);
});

test("Slack staging failure rolls back the history pointer, attachment tracking and final delivery", async () => {
  const { SlackSurface } = await import("../../src/surfaces/slack.js");
  const { attachedFiles, rememberFiles } = await import("../../src/db/session-files.js");
  const updates: string[] = [];
  const client = { chat: { async update(message: { text: string; blocks?: unknown[] }) {
    if (message.blocks) updates.push(message.text);
    return { ok: true };
  } } };
  const threadTs = "staging-rollback";
  const threadKey = slackThreadKey({ channel: "room", threadTs, teamId: "T1", botUserId: "UB" });
  const { sessionId } = await db.getOrCreateSession(threadKey, "room");
  const run = (question: string) => runTurn(new SlackSurface({
    channel: "room", threadTs, placeholderTs: "placeholder", teamId: "T1", botUserId: "UB",
    client: client as unknown as ConstructorParameters<typeof SlackSurface>[0]["client"],
  }), { question, context: ctx, prepareAttachments: async () => ({
    files: [], onSuccess: () => rememberFiles("qa", threadKey, sessionId, ["file-24"]),
  }) });
  db.getDb().exec(`CREATE TEMP TRIGGER simulate_full_disk AFTER INSERT ON harness_slack_replies
    BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`);
  steps.push("Lost answer", "New answer");
  try {
    await assert.rejects(run("Lost turn"), /simulated storage failure/);
  } finally {
    db.getDb().exec("DROP TRIGGER simulate_full_disk");
  }
  assert.equal(bindingFor(sessionId).committed, 0);
  assert.deepEqual(updates, []);
  assert.equal(attachedFiles("qa", threadKey, sessionId).size, 0);
  assert.equal(db.getDb().prepare("SELECT count(*) FROM harness_slack_replies").pluck().get(), 0);
  assert.equal(await run("Retry"), "answered");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages), /Lost answer|Lost turn/);
  assert.deepEqual(updates, ["New answer"]);
  assert.ok(attachedFiles("qa", threadKey, sessionId).has("file-24"));
});

test("signed Linear webhook retries produce one reply per event across agent and worker restarts",
  { timeout: 15_000 }, async t => {
    const { createLinearServer, listen, WEBHOOK_PATH } = await import("../../src/surfaces/linear/server.js");
    const { LinearAgent } = await import("../../src/surfaces/linear/agent.js");
    const { registerSurface } = await import("../../src/surfaces/registry.js");
    registerSurface({ id: "linear", name: "Linear", scheduling: false });
    const identity = { organizationId: "org-test", appUserId: "app-test" };
    const posted: Array<{ id: string; type: string; body: string }> = [];
    const startAgent = () => {
      const agent = new LinearAgent({
        ready: Promise.resolve(), getIdentity: async () => ({ ...identity, organizationName: "Test" }),
        linear: { async createActivity(id, content) { posted.push({ id, ...content }); } },
        runTurn, stopThread, activityRetryDelaysMs: [],
      });
      agent.resume({ ...identity, organizationName: "Test" });
      return agent;
    };
    let agent = startAgent();
    const secret = "loopback-test-secret";
    let handled!: () => void;
    const server = createLinearServer({
      webhookSecret: secret,
      admit(payload) {
        const accepted = agent.admit(payload);
        if (!accepted) handled();
        return accepted;
      },
      onEvent(payload) { void agent.handle(payload).then(handled); },
    });
    await listen(server, 0, "127.0.0.1");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port + WEBHOOK_PATH;
    const session = { id: "e2e-test", creator: { id: "human", name: "Reviewer" }, issue: { identifier: "TEST-7" } };
    async function deliver(event: object, valid = true) {
      const body = JSON.stringify({ type: "AgentSessionEvent", ...identity, agentSession: session, ...event,
        webhookTimestamp: Date.now() });
      const done = new Promise<void>(resolve => { handled = resolve; });
      const signature = createHmac("sha256", valid ? secret : "wrong").update(body).digest("hex");
      const response = await fetch(url, { method: "POST", body, headers: { "Linear-Signature": signature } });
      assert.equal(response.status, valid ? 200 : 401);
      await response.text();
      if (valid) await done;
      await agent.idle();
    }
    const start = requests.length;
    const event = { action: "created", promptContext: "Describe the issue" };
    await deliver(event, false);
    await deliver({ ...event, organizationId: "different" });
    assert.equal(posted.length, 0);
    steps.push("Original response", "Follow-up response");
    await deliver(event);
    agent = startAgent();
    await deliver(event);
    const key = "linear:" + session.id;
    const first = db.getSessionId(key);
    assert.match(first!, /^harness_/);
    await closeIdleWorkers();
    const followup = { action: "prompted", agentActivity: { id: "followup-1",
      content: { body: "Continue" }, user: { id: "another-user", name: "Reader" } } };
    await deliver(followup);
    agent = startAgent();
    await deliver(followup);
    assert.equal(posted.filter(a => a.type === "thought").length, 2);
    assert.equal(db.getSessionId(key), first);
    assert.equal(requests.length, start + 2);
    assert.ok(requests.slice(start).every(b => !names(b).some(n => n.startsWith("scheduler_"))));
    assert.match(JSON.stringify(requests.at(-1)!.messages), /Original response/);
    assert.deepEqual(posted.filter(a => a.type !== "thought"), [
      {id: session.id, type: "response", body: "Original response"},
      {id: session.id, type: "response", body: "Follow-up response"},
    ]);
  });

test("Linear has no scheduler, a missing history never starts a replacement", async () => {
  const sessionId = newHarnessSession("qa", "linear", "linear:abc");
  steps.push("Issue reply");
  const question = { sessionId, repo, ctx, question: "Explain the issue" };
  assert.equal((await askQuestion(question)).text, "Issue reply");
  assert.ok(!names(requests.at(-1)!).some(n => n.startsWith("scheduler_")));
  const previous = process.env.HARNESS_DB_PATH;
  process.env.HARNESS_DB_PATH = join(tmp, "unavailable.db");
  try {
    const result = await askQuestion(question);
    assert.equal(result.failed, true);
    assert.match(result.text, /conversation is unavailable/);
  } finally {
    process.env.HARNESS_DB_PATH = previous;
  }
});

test("Stop interrupts a blocked model call and drops the queued Linear turn", async () => {
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  steps.push(() => notify());
  let replies = 0;
  const surface = {
    kind: "linear", threadKey: "linear:blocked", scopeId: "linear", runKey: "stop",
    async reply() { replies++; },
  };
  const request = { question: "Block", context: ctx };
  const active = runTurn(surface, request);
  await Promise.race([started, active.then(() => assert.fail("Ended before Stop"))]);
  const queued = runTurn(surface, request);
  const time = Date.now();
  assert.equal(stopThread(surface.threadKey), true);
  assert.deepEqual(await Promise.all([active, queued]), ["stopped", "stopped"]);
  assert.ok(Date.now() - time < 5000);
  assert.equal(replies, 0);
});

test("Keep Waiting extends a busy Slack turn while another thread answers and its own follow-up queues",
  { timeout: 30_000 }, async () => {
    const { getRun } = await import("../../src/run-registry.js");
    let release!: (text: string) => void;
    const wait = new Promise<string>(resolve => { release = resolve; });
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const replies: string[] = [];
    const turn = (threadKey: string, runKey: string) => runTurn({
      kind: "slack", threadKey, scopeId: "room", runKey,
      async reply(text) { replies.push(text); },
    }, { question: runKey, context: ctx });
    steps.push(() => { ready(); return wait; }, "Independent", "Queued");
    const first = turn("busy", "active");
    await Promise.race([started, first.then(() => assert.fail("The first turn exited before streaming"))]);
    const run = getRun("active")!;
    run.budget.deadlineAt = Date.now() + 250;
    const next = turn("busy", "followup");
    const independent = turn("other", "independent");
    try {
      assert.equal(getRun("followup"), undefined);
      await new Promise(resolve => setTimeout(resolve, 110));
      run.budget.deadlineAt = Date.now() + 20_000;
      assert.equal(await independent, "answered");
      assert.deepEqual(replies, ["Independent"]);
      assert.ok(!JSON.stringify(requests.at(-1)).includes("followup"));
    } finally {
      release("Extended");
    }
    assert.deepEqual(await Promise.all([first, next]), ["answered", "answered"]);
    assert.deepEqual(replies, ["Independent", "Extended", "Queued"]);
    const body = JSON.stringify(requests.at(-1)!.messages);
    assert.ok(body.includes("Extended"));
    assert.ok(!body.includes("Independent"));
  });
