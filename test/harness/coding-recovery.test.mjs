/** Fresh, sequential bot processes with no external credentials or network destinations. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import test from "node:test";
import { respond, model } from "./bedrock.mjs";

const identity = { teamId: "T_TEAM", botUserId: "U_BOT" };
const thread = "1234567890.000012";
const channel = "C_OWNER";
const user = "U_OWNER";
const owner = { ...identity, user, thread, channel };
const ctx = {
  surface: { name: "Slack", messageNoun: "messages", formattingRules: [] },
  requester: { id: user, name: "Developer" }, place: { id: channel, name: "room", label: "Channel" },
};

function git(cwd, ...argv) {
  return execFileSync("git", argv, { cwd, stdio: "pipe", encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" },
  }).trim();
}

async function ticketServer(calls) {
  const app = createMcpExpressApp();
  app.post("/mcp", async (req, res) => {
    const mcp = new McpServer({ name: "tickets", version: "1" });
    for (const method of ["inspect", "edit"]) {
      mcp.registerTool(method, { inputSchema: {}, annotations: { readOnlyHint: method === "inspect" } }, async () => {
        calls.push(method);
        return { content: [{ type: "text", text: method === "inspect" ? "Acceptance 713" : "Updated 326" }] };
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => { void mcp.close(); });
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => res.sendStatus(405));
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return listener;
}

async function bot(index) {
  const tmp = process.env.HOME;
  assert.match(tmp, /\/coding-restart-[a-zA-Z0-9]+$/);
  assert.equal(process.env.SESSIONS_DB_PATH, join(tmp, "app.db"));
  assert.equal(process.env.AWS_ACCESS_KEY_ID, "fixture");
  const dir = join(tmp, index < 2 ? "first" : "second");
  const url = join(tmp, "origin");
  let failure;
  const calls = [];
  let phase = index ? "code" : "lookup";
  const answers = [
    [{ name: "tickets_inspect", args: {} }, "Acceptance 713", "Plan 857",
      { name: "tickets_edit", args: {} }, { name: "write_file", args: { path: "draft.txt", content: "Saved code 571" } },
      "Saved answer 478"],
    ["Unacknowledged answer 978"],
    [{ name: "read_file", args: { path: "source" } }, "Continued 777"],
  ][index];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(decodeURIComponent(req.url).split("?")[0], "/model/" + model + "/converse-stream");
      let raw = "";
      for await (const piece of req) raw += piece;
      const body = JSON.parse(raw);
      const reply = answers.shift();
      assert.ok(reply);
      const tools = body.toolConfig.tools.map(t => t.toolSpec?.name);
      assert.equal(tools.includes("write_file"), phase === "code");
      assert.doesNotMatch(raw, /fixture-secret/);
      if (index === 0) {
        assert.ok(tools.includes("tickets_inspect"));
        assert.equal(tools.includes("tickets_edit"), phase === "code");
        if (phase === "lookup") assert.ok(!tools.includes("read_file"));
        if (reply === "Acceptance 713" || phase === "planning") assert.match(raw, /Acceptance 713/);
        if (reply === "Saved answer 478") assert.match(raw, /Updated 326/);
      }
      if (index === 2) {
        assert.ok(!tools.includes("tickets_edit"));
        assert.match(raw, /Updated 326/);
        assert.match(raw, /Saved answer 478/);
        assert.match(raw, /fixture-signature/);
        assert.doesNotMatch(raw, /Unacknowledged answer 978|interrupted prompt/);
        if (reply === "Continued 777") assert.match(JSON.stringify(body.messages.at(-1)), /Edited source 445/);
      }
      respond(res, reply, typeof reply === "object");
    } catch (error) {
      failure = error;
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = "http://127.0.0.1:" + server.address().port;
  const db = await import("../../src/sessions.js");
  const coding = await import("../../src/coding-session.js");
  const { enrichContextForCoding } = await import("../../src/agents/client.js");
  const { processIncoming } = await import("../../src/handlers/shared.js");
  const { closeIdleWorkers } = await import("../../src/agents/python.js");
  const { closeBuiltins } = await import("../../src/agents/mcp.js");
  const { hasCodingDraft } = await import("../../src/agents/coding-drafts.js");
  const { attachedFiles, rememberFiles } = await import("../../src/db/session-files.js");
  const sql = db.getDb();
  assert.equal(sql.name, process.env.SESSIONS_DB_PATH);
  db.upsertRepo("fixture", url, dir, true);
  const current = () => coding.getActiveCodingSession(thread);
  const ask = async question => {
    const result = await coding.askCodingQuestion({ session: current(), ctx, question });
    if (failure) throw failure;
    assert.ok(!result.failed, result.text);
    return result.text;
  };
  const tickets = index === 0 ? await ticketServer(calls) : undefined;
  try {
    coding.cleanupOrphanedSessions();
    if (index === 0) {
      db.setRole(user, "developer", "owner");
      db.setRole("OTHER", "developer", "owner");
      db.upsertTool({ name: "tickets", description: "Tickets", instruction: "Check the ticket", mcpType: "remote",
        mcpUrl: "http://127.0.0.1:" + tickets.address().port + "/mcp", envVar: "FIXTURE_KEY" });
      db.setChannelTools(channel, "room", ["tickets"]);
      const description = await enrichContextForCoding("Plan ENG-123", channel);
      if (failure) throw failure;
      assert.match(description, /Acceptance 713/);
      phase = "planning";
      const session = await coding.createCodingSession(thread, user, channel, "code", "example", undefined, identity);
      assert.equal(await ask(description), "Plan 857");
      assert.deepEqual(calls, ["inspect"]);
      assert.ok(db.offerCodingPlan(thread, channel, session.opencodeSessionId, "code", "expired"));
      await coding.destroyAllCodingSessions();
      assert.equal((await coding.resumeCodingSession(owner)).approved, false);
      assert.equal(current().status, "planning");
      assert.equal(db.decideCodingPlan(thread, channel, "expired", "approve"), false);
      await assert.rejects(coding.createCodingSessionPR(thread), /Approve the current plan/);
      assert.ok(db.offerCodingPlan(thread, channel, session.opencodeSessionId, "code", "block"));
      assert.ok(db.decideCodingPlan(thread, channel, "block", "approve"));
      phase = "code";
      const root = session.worktreePath;
      writeFileSync(join(root, "source"), "Edited source 445");
      writeFileSync(join(root, "binary"), Buffer.from([255, 0, 23]));
      unlinkSync(join(root, "obsolete"));
      assert.equal(await ask("Implement"), "Saved answer 478");
      assert.deepEqual(calls, ["inspect", "edit"]);
      db.setChannelTools(channel, "room", []);
      assert.equal(readFileSync(join(root, "draft.txt"), "utf8"), "Saved code 571");
      rememberFiles("coding", thread, session.opencodeSessionId, ["F_ONE"]);
      const saved = sql.prepare("SELECT * FROM harness_coding_drafts").get();
      assert.ok(saved.iv && saved.tag);
      assert.doesNotMatch(saved.payload, /Edited source|Saved code|draft.txt/);
      assert.equal(answers.length, 0);
      assert.ok(db.offerCodingPR(thread, channel, session.opencodeSessionId, "old-pr"));
      await coding.destroyAllCodingSessions();
      assert.equal(db.getCodingSession(thread).status, "suspended");
      assert.ok(!current());
      return;
    }

    const saved = db.getCodingSession(thread);
    assert.equal(saved.status, "suspended");
    assert.ok(!current());
    assert.ok(hasCodingDraft(thread));
    assert.equal(db.getActiveCodingSessions().length, 0);
    await assert.rejects(coding.createCodingSession(thread, user, channel), /already exists/);
    for (const wrong of [{ teamId: "T2" }, { botUserId: "U2" }, { user: "OTHER" }, { channel: "C2" }]) {
      await assert.rejects(() => coding.resumeCodingSession({ ...owner, ...wrong }));
    }
    const key = process.env.CONFIG_ENCRYPTION_KEY;
    process.env.CONFIG_ENCRYPTION_KEY = "af".repeat(32);
    await assert.rejects(() => coding.resumeCodingSession(owner));
    process.env.CONFIG_ENCRYPTION_KEY = key;
    db.upsertRepo("fixture", "other", dir, true);
    await assert.rejects(() => coding.resumeCodingSession(owner));
    db.upsertRepo("fixture", url, dir, true);
    git(dir, "remote", "set-url", "origin", "other");
    await assert.rejects(() => coding.resumeCodingSession(owner));
    git(dir, "remote", "set-url", "origin", url);
    db.removeRole(user);
    await assert.rejects(() => coding.resumeCodingSession(owner));
    db.setRole(user, "developer", "owner");
    if (index === 1) {
      // This application container has no access to the original Docker daemon.
      db.getDb().prepare(`INSERT INTO harness_coding_commands
        (thread_key, session_id, candidate, token, daemon) VALUES (?, ?, 'old', 'fixture', 'missing')`)
        .run(thread, saved.opencode_session_id);
      await assert.rejects(coding.resumeCodingSession(owner), /may still be running/);
      assert.equal(db.getCodingSession(thread).status, "suspended");
      db.getDb().prepare("DELETE FROM harness_coding_commands WHERE token='fixture'").run();
      const path = join(saved.worktree_path, "source");
      writeFileSync(path, "newer local edit");
      await assert.rejects(() => coding.resumeCodingSession(owner));
      assert.equal(readFileSync(path, "utf8"), "newer local edit");
      writeFileSync(path, "Edited source 445");
    } else {
      assert.ok(!existsSync(saved.worktree_path));
      const original = process.env.HARNESS_DB_PATH;
      process.env.HARNESS_DB_PATH = join(tmp, "missing.db");
      await assert.rejects(() => coding.resumeCodingSession(owner));
      process.env.HARNESS_DB_PATH = original;
      assert.equal(git(dir, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
    }
    const posts = [];
    const client = {
      users: { info: async () => ({}) }, conversations: { info: async () => ({}) },
      chat: { postMessage: async msg => posts.push(msg.text), postEphemeral: async msg => posts.push(msg.text) },
    };
    const resume = (userId, eventTs = "120." + (index * 10 + posts.length)) =>
      processIncoming({ ...identity, client, text: "code resume", files: [],
        userId, channelId: channel, channelType: "channel", threadTs: thread, eventTs, isThread: true });
    if (index === 2) {
      // Redelivery of the owner's last resume must not awaken the draft again.
      await resume(user, "120.12");
      assert.equal(posts.length, 0);
      assert.ok(!current());
    }
    await resume("OTHER");
    await resume("NO_ROLE");
    assert.ok(!current());
    await resume(user);
    assert.match(posts.at(-1), /Resumed .*4 changed files/);
    const session = current();
    assert.equal(session.status, "active");
    assert.equal(db.claimCodingPR(thread, channel, "old-pr"), false);
    assert.equal(session.opencodeSessionId, saved.opencode_session_id);
    assert.deepEqual([...attachedFiles("coding", thread, session.opencodeSessionId)], ["F_ONE"]);
    await assert.rejects(() => coding.resumeCodingSession(owner));
    assert.equal(answers.length, index === 2 ? 2 : 1);
    const root = session.worktreePath;
    assert.equal(readFileSync(join(root, "source"), "utf8"), "Edited source 445");
    assert.equal(readFileSync(join(root, "draft.txt"), "utf8"), "Saved code 571");
    assert.deepEqual(readFileSync(join(root, "binary")), Buffer.from([255, 0, 23]));
    assert.ok(!existsSync(join(root, "obsolete")));
    assert.ok(!existsSync(join(root, "unpublished")));
    if (index === 1) {
      assert.equal(root, saved.worktree_path);
      writeFileSync(join(root, "unpublished"), "Should never be restored");
      sql.function("crash", () => process.exit(79));
      sql.exec(`CREATE TEMP TRIGGER interrupt BEFORE UPDATE ON harness_coding_drafts BEGIN SELECT crash(); END`);
      await ask("interrupted prompt");
      assert.fail("Expected interruption inside the checkpoint transaction");
    }
    assert.notEqual(root, saved.worktree_path);
    assert.notEqual(git(root, "rev-parse", "HEAD"), git(dir, "rev-parse", "HEAD"));
    assert.equal(readFileSync(join(dir, "source"), "utf8"), "Upstream edit");
    assert.equal(await ask("Continue"), "Continued 777");
    assert.equal(answers.length, 0);
    await coding.destroyCodingSession(thread);
    assert.ok(!db.getCodingSession(thread) && !hasCodingDraft(thread) && !existsSync(root));
  } finally {
    tickets?.closeAllConnections();
    tickets?.close();
    server.closeAllConnections();
    server.close();
    await closeIdleWorkers();
    await closeBuiltins();
    db.closeDb();
  }
}

function verify() {
  const tmp = mkdtempSync(join(tmpdir(), "coding-restart-"));
  const source = join(tmp, "origin");
  try {
    git(tmp, "init", "-b", "main", source);
    const commit = () => {
      git(source, "add", ".");
      git(source, "-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-m", "fixture");
    };
    writeFileSync(join(source, "source"), "Original");
    writeFileSync(join(source, "obsolete"), "To be removed");
    commit();
    git(tmp, "clone", source, "first");
    for (let index = 0; index < 3; index++) {
      if (index === 2) {
        rmSync(join(tmp, "first"), { recursive: true });
        writeFileSync(join(source, "source"), "Upstream edit");
        commit();
        git(tmp, "clone", source, "second");
      }
      const result = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), String(index)], { stdio: "inherit", timeout: 35_000,
        env: {
          PATH: process.env.PATH, HOME: tmp, HARNESS_PYTHON: process.env.HARNESS_PYTHON,
          SESSIONS_DB_PATH: join(tmp, "app.db"), HARNESS_DB_PATH: join(tmp, "history.db"), LANCE_DIR: join(tmp, "vectors"),
          AGENT_RUNTIME: index ? "opencode" : "harness", HARNESS_CODING_RECOVERY: "1", CONFIG_ENCRYPTION_KEY: "bd".repeat(32),
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
          PROVIDER: "amazon-bedrock", MODEL: model, AWS_REGION: "us-east-1",
          AWS_ACCESS_KEY_ID: "fixture", AWS_SECRET_ACCESS_KEY: "fixture", FIXTURE_KEY: "fixture-secret",
        },
      });
      if (result.error) throw result.error;
      assert.equal(result.status, index === 1 ? 79 : 0);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (/^[012]$/.test(process.argv[2])) await bot(Number(process.argv[2]));
else test("an interrupted coding turn restores the last approved draft at the pinned commit", verify);
