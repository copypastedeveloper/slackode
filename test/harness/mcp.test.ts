import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import bolt from "@slack/bolt";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  tmp, repo, db, ctx, names, steps, requests, closeIdleWorkers, askQuestion, newHarnessSession,
  bindingFor,
} from "./fixture.js";

test("the last removed MCP registration stays removed across startup", () => {
  const seed = join(tmp, "tools.json");
  writeFileSync(seed, JSON.stringify({ seeded: {
    description: "Fixture", instruction: "Read", mcp: { type: "remote", url: "https://example.invalid", oauth: true },
  } }));
  db.seedToolsFromFile(seed);
  assert.equal(db.getToolFromDb("seeded")?.auth_type, "oauth");
  assert.equal(db.removeTool("seeded"), true);
  assert.deepEqual(db.getAllTools(), []);
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { seedToolsFromFile, closeDb } from "./src/sessions.ts";
    seedToolsFromFile(process.argv[1]);
    closeDb();`, seed]);
  assert.deepEqual(db.getAllTools(), []);
});

test("both engines wait for a required local MCP key while keyless services still start", async t => {
  const { openMcp } = await import("../../src/mcp/list-tools.js");
  const { writeOpencodeConfig } = await import("../../src/opencode-config.js");
  const configDir = join(tmp, "local-config");
  mkdirSync(configDir);
  const config = async () => {
    await writeOpencodeConfig(configDir);
    return JSON.parse(readFileSync(join(configDir, "opencode.json"), "utf8")).mcp;
  };
  const marker = join(tmp, "local-launched");
  const service = (name: string, requiresKey: boolean) => db.upsertTool({
    name, description: "Directory", instruction: "Search", mcpType: "local",
    mcpEnvPassthrough: requiresKey, envVar: requiresKey ? "FIXTURE_DIRECTORY_KEY" : undefined,
    mcpCommand: [process.execPath, "--import", "tsx", "--input-type=module", "-e", `
      import { writeFileSync } from "node:fs";
      writeFileSync(process.argv[1], "started");
      if (process.env.FIXTURE_DIRECTORY_KEY !== ${requiresKey ? '"directory-key"' : "undefined"}) process.exit(1);
      await import("./src/mcp/scheduler-server.ts");
    `, marker],
  });
  service("keyed", true);
  service("keyless", false);
  t.after(() => { db.removeTool("keyed"); db.removeTool("keyless"); });
  const initial = await config();
  assert.equal(initial.keyed, undefined);
  assert.ok(initial.keyless.enabled);
  await assert.rejects(openMcp(db.getToolFromDb("keyed")!), /requires an API key/);
  assert.equal(existsSync(marker), false);
  db.setToolKey("keyed", "directory-key");
  assert.deepEqual((await config()).keyed.environment, { FIXTURE_DIRECTORY_KEY: "directory-key" });
  for (const name of ["keyless", "keyed"]) {
    const connection = await openMcp(db.getToolFromDb(name)!);
    try {
      assert.ok(connection.tools.some(tool => tool.name === "list_scheduled_jobs"));
    } finally {
      await connection.client.close();
    }
  }
});

test("MCP omits invalid, unsupported and oversized binaries without losing other results", async () => {
  const { mcpContent } = await import("../../src/agents/mcp.js");
  const { MAX_FILE_SIZE_BYTES } = await import("../../src/attachments.js");
  const files: { mime: string; dataUri: string }[] = [];
  const full = Buffer.alloc(MAX_FILE_SIZE_BYTES).toString("base64");
  const content = mcpContent([
    {type: "image", mimeType: "image/png", data: "invalid!" },
    {type: "audio", mimeType: "audio/ogg", data: "AQID"},
    {type: "resource", resource: {uri: "fixture:///data.zip", mimeType: "application/zip", blob: "AQID"}},
    {type: "resource", resource: {uri: "fixture:///full.pdf", mimeType: "application/pdf", blob: full}},
    {type: "image", mimeType: "image/gif", data: "AQID"},
    {type: "text", text: "kept", _meta: { data: "private" }},
  ], files);
  assert.equal(files.length, 1);
  assert.equal(files[0].mime, "application/pdf");
  assert.equal(files[0].dataUri.length, "data:application/pdf;base64,".length + full.length);
  for (const pos of [0, 1, 2, 4]) assert.match(JSON.stringify(content[pos]), /omitted/);
  assert.deepEqual(content.at(-1), {type: "text", text: "kept"});
  assert.doesNotMatch(JSON.stringify(content), /invalid!|AQID|data:|private/);
});

test("a lost MCP write receipt stops retries across workers until an admin verifies the outcome", async t => {
  const { handleToolCommand } = await import("../../src/handlers/tool-commands.js");
  const { setRole, removeRole } = await import("../../src/db/permissions.js");
  const command = (text: string, user = "Ureview", room = "Dreview") =>
    handleToolCommand(text, room, user, "123.456", {} as Parameters<typeof handleToolCommand>[4]);
  const app = createMcpExpressApp();
  let writes = 0;
  let reads = 0;
  let drop = true;
  let during: string | null = null;
  app.post("/mcp", async (req, res) => {
    const mcp = new McpServer({ name: "inbox", version: "1" });
    mcp.registerTool("publish", { inputSchema: {}, annotations: { readOnlyHint: false } }, async () => {
      writes++;
      if (drop) {
        drop = false;
        res.destroy();
      } else if (writes === 3) {
        const { pendingWrites } = await import("../../src/agents/tool-writes.js");
        const receipt = pendingWrites().find(row => row.server === "inbox")!;
        during = await command("tool reconcile " + receipt.id + " absent");
      } else if (writes === 4) {
        // Publication succeeded, then the remote application's follow-up failed.
        return { isError: true, content: [{ type: "text", text: "private-application-error, retry" }] };
      }
      return { content: [{ type: "text", text: "private-write-result" }] };
    });
    mcp.registerTool("lookup", { inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
      reads++;
      return { content: [{ type: "text", text: "found" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => { void mcp.close(); });
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.sendStatus(405); });
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
    db.removeTool("inbox");
    db.clearChannelTools("room");
    removeRole("Ureview");
    delete process.env.INBOX_CREDENTIAL;
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  process.env.INBOX_CREDENTIAL = "private-inbox-token";
  db.upsertTool({ name: "inbox", description: "Inbox", instruction: "Check the inbox",
    mcpType: "remote", mcpUrl: `http://127.0.0.1:${address.port}/mcp`, envVar: "INBOX_CREDENTIAL" });
  db.setChannelTools("room", "room", ["inbox"]);
  setRole("Ureview", "admin", "fixture");
  const sessionId = newHarnessSession("qa", "room", "write-recovery");
  const opts = { sessionId, ctx, repo, question: "Publish private-draft", tools: ["inbox"] };
  const write = { tool: "inbox_publish", args: {} };
  const read = { tool: "inbox_lookup", args: {} };
  const start = requests.length;
  steps.push(write, write, "Published again");
  const lost = await askQuestion(opts);
  assert.equal(writes, 1, "an accepted write was retried after a lost response");
  assert.equal(requests.length, start + 1);
  assert.equal(lost.failed, true);
  assert.match(lost.text, /verify/i);
  steps.length = 0;
  const id = lost.text.match(/[a-f0-9-]{36}/)?.[0];
  assert.ok(id);
  assert.equal(bindingFor(sessionId).committed, 0);
  await closeIdleWorkers();
  const pending = (await command("tool pending"))!;
  assert.ok(pending.includes(id) && pending.includes("inbox") && pending.includes("publish"));
  assert.doesNotMatch(pending, /private-|127\.0\.0\.1/);
  const applied = "tool reconcile " + id + " applied";
  assert.match((await command(applied, "Uother"))!, /admin/i);
  assert.match((await command(applied, "Ureview", "Cpublic"))!, /direct message/i);
  steps.push(read, "Found");
  await askQuestion({ ...opts, question: "Check the service" });
  assert.equal(reads, 1);
  assert.ok(!names(requests.at(-1)!).includes("inbox_publish"));
  assert.ok((await command("tool pending"))!.includes(id));
  assert.match((await command(applied))!, /recorded/i);
  assert.match((await command(applied))!, /no pending/i);
  assert.equal(writes, 1);
  steps.push("Already sent");
  await askQuestion({ ...opts, question: "What happened?" });
  assert.ok(!names(requests.at(-1)!).includes("inbox_publish"));
  assert.match(JSON.stringify(requests.at(-1)!.messages), /verified.*applied/i);
  steps.push(write, "A different publication");
  await askQuestion({ ...opts, question: "Publish a new draft" });
  assert.equal(writes, 2);
  assert.doesNotMatch((await command("tool pending"))!, /inbox/);
  // The service replies, then the model request after it gets a 400.
  // The next prompt must not suggest sending the same change again.
  steps.push(write);
  const providerFailure = await askQuestion({ ...opts, question: "Send another draft" });
  assert.match(during ?? "", /still active/i);
  assert.equal(providerFailure.failed, true);
  assert.match(providerFailure.text, /review receipt/);
  assert.doesNotMatch(providerFailure.text, /Please retry|private-write-result/i);
  const returned = (await command("tool pending"))!;
  assert.match(returned, /reply received, turn interrupted/);
  const returnedId = providerFailure.text.match(/[a-f0-9-]{36}/)?.[0];
  assert.ok(returnedId && returned.includes(returnedId));
  assert.match((await command("tool reconcile " + returnedId + " applied"))!, /recorded/i);
  assert.equal(writes, 3);
  const next = newHarnessSession("qa", "room", "application-error");
  const before = requests.length;
  steps.push(write, write, "Published again");
  const uncertain = await askQuestion({ ...opts, sessionId: next });
  assert.equal(writes, 4, "the model repeated a change after an application-level error");
  assert.equal(requests.length, before + 1);
  assert.equal(uncertain.failed, true);
  assert.doesNotMatch(uncertain.text, /private-application-error/);
  const uncertainId = uncertain.text.match(/[a-f0-9-]{36}/)?.[0];
  assert.ok(uncertainId && (await command("tool pending"))!.includes(uncertainId));
  assert.match((await command("tool reconcile " + uncertainId + " applied"))!, /recorded/i);
});

test("remote MCP honors discovery, filters and rotated credentials across turns", async t => {
  const { listMcpTools } = await import("../../src/mcp/list-tools.js");
  const app = createMcpExpressApp();
  const calls: string[] = [];
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg==";
  const pdf = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
  let reply: "text" | "structured" | "both" | "error" | "media" = "text";
  const methods = ["find_issue", "edit_issue"];
  app.post("/mcp", async (req, res) => {
    const mcp = new McpServer({ name: "fixture", version: "1" });
    for (const name of methods) {
      mcp.registerTool(name, { inputSchema: {}, annotations: { readOnlyHint: name === "find_issue" } }, async () => {
        calls.push(`${req.headers.authorization}/${name}`);
        if (reply === "error") return { isError: true, content: [{ type: "text", text: "query rejected" }] };
        if (reply === "media") return {
          content: [
            { type: "text", text: "display label" },
            { type: "image", mimeType: "image/png", data: pixel },
            { type: "resource", resource: { uri: "fixture:///report.pdf", mimeType: "application/pdf",
              blob: pdf, _meta: { internal: "private metadata" } } },
            { type: "resource", resource: { uri: "fixture:///note", text: "embedded note",
              _meta: { internal: "private metadata" } } },
            { type: "resource_link", name: "reference", uri: "https://fixture.invalid/reference" },
          ],
          structuredContent: { issue: "media-108" },
        };
        if (reply !== "text") return {
          content: reply === "both" ? [{ type: "text", text: "short display label" }] : [],
          structuredContent: { issue: "structured-108", state: "pending" },
          _meta: { internal: "client-metadata-only" },
        };
        return { content: [{ type: "text", text: "ticket 108" }] };
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => { void mcp.close(); });
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.sendStatus(405); });
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
    db.removeTool("tracker");
    db.clearChannelTools("room");
    delete process.env.FIXTURE_BEARER;
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  db.upsertTool({ name: "tracker", description: "Tracker", instruction: "Find tickets",
    mcpType: "remote", mcpUrl: `http://127.0.0.1:${address.port}/mcp`, envVar: "FIXTURE_BEARER" });
  db.setChannelTools("room", "room", ["tracker"]);
  db.setToolAllowedTools("tracker", ["find_*"]);
  const { sessionId } = await db.getOrCreateSession("tracker", "room");
  for (const token of ["test-key-one", "test-key-two"]) {
    process.env.FIXTURE_BEARER = token;
    assert.deepEqual(await listMcpTools(db.getToolFromDb("tracker")!), ["edit_issue", "find_issue"]);
    steps.push({ tool: "tracker_find_issue", args: {} }, "Done");
    const result = await askQuestion({ sessionId, ctx, repo, question: "Find", tools: ["tracker"] });
    assert.equal(result.text, "Done");
    assert.deepEqual(names(requests.at(-1)!).filter(n => n.startsWith("tracker_")), ["tracker_find_issue"]);
    assert.match(JSON.stringify(requests.at(-1)), /ticket 108/);
    assert.ok(!JSON.stringify(requests).includes(token));
  }
  const { enrichContextForCoding } = await import("../../src/agents/client.js");
  steps.push({ tool: "tracker_find_issue", args: {} }, "ticket 108");
  const description = await enrichContextForCoding("Please implement ENG-108", "room", { userId: "U123", threadKey: "ticket" });
  assert.deepEqual(db.getDb().prepare("SELECT activity, input_tokens FROM turns WHERE user_id='U123' AND thread_key='ticket'")
    .get(), { activity: "enrich", input_tokens: 24 });
  assert.match(description, /<enriched_context>\nticket 108/);
  assert.deepEqual(names(requests.at(-1)!), ["tracker_find_issue"]);
  for (const kind of ["structured", "both", "error"] as const) {
    reply = kind;
    const before = calls.length;
    steps.push({ tool: "tracker_find_issue", args: {} }, "Received");
    const response = await askQuestion({ sessionId, ctx, repo, question: "Lookup", tools: ["tracker"] });
    assert.equal(response.text, "Received");
    assert.equal(calls.length, before + 1);
    const last = requests.at(-1)!.messages.at(-1)!;
    assert.equal(last.role, "tool");
    const payload = JSON.parse(String(last.content));
    assert.equal(JSON.stringify(payload).includes("client-metadata-only"), false);
    if (reply === "error") {
      assert.match(JSON.stringify(payload), /query rejected/);
      assert.equal(payload.isError, true);
    } else {
      assert.deepEqual(payload.structuredContent, { issue: "structured-108", state: "pending" });
      if (reply === "both") assert.match(JSON.stringify(payload.content), /short display label/);
    }
  }
  reply = "media";
  const media = await db.getOrCreateSession("media", "room");
  const beforeMedia = calls.length;
  steps.push({ tool: "tracker_find_issue", args: {} }, "Looked up", "Remembered files");
  for (const expected of ["Looked up", "Remembered files"]) {
    const response = await askQuestion({ sessionId: media.sessionId, ctx, repo, question: "Inspect the report", tools: ["tracker"] });
    assert.equal(response.text, expected);
    const history = requests.at(-1)!.messages;
    const payload = JSON.stringify(history.filter(m => m.role === "tool"));
    assert.match(payload, /display label/);
    assert.match(payload, /embedded note/);
    assert.match(payload, /media-108/);
    assert.match(payload, /fixture.invalid\/reference/);
    assert.ok(!payload.includes(pixel) && !payload.includes(pdf));
    assert.doesNotMatch(JSON.stringify(history), /private metadata/);
    const content = history.flatMap(m => Array.isArray(m.content) ? m.content : []);
    assert.equal(content.filter(c => c.type === "image_url" && c.image_url.url === "data:image/png;base64," + pixel).length, 1);
    assert.equal(content.filter(c => c.type === "file" && c.file.file_data === "data:application/pdf;base64," + pdf).length, 1);
    await closeIdleWorkers();
  }
  assert.equal(calls.length - beforeMedia, 1);
  reply = "text";
  const { retryConfigureModal, saveConfigureSubmission } = await import("../../src/handlers/tool-configure.js");
  const { writeOpencodeConfig } = await import("../../src/opencode-config.js");
  const configDir = join(tmp, "generated-config");
  mkdirSync(configDir);
  const config = async () => {
    await writeOpencodeConfig(configDir);
    return JSON.parse(readFileSync(join(configDir, "opencode.json"), "utf8"));
  };
  const modal = async () => {
    type Modal = { private_metadata: string; blocks: Array<{
      element?: { initial_options?: Array<{ value: string }> };
    }> };
    let latest!: Modal;
    const fake = { views: { async update({view}: {view: Modal}) { latest = view; } } };
    await retryConfigureModal(fake as unknown as Parameters<typeof retryConfigureModal>[0], "fixture", "tracker");
    const checked = latest.blocks.flatMap(b => b.element?.initial_options?.map(o => o.value) ?? []);
    return {
      checked,
      save: (values: string[]) => saveConfigureSubmission({
        private_metadata: latest.private_metadata,
        state: { values: { tools_0: { sel: { selected_options: values.map(value => ({value})) } } } },
      }),
    };
  };
  const checklist = await modal();
  assert.deepEqual(checklist.checked, ["find_issue"]);
  assert.equal(checklist.save(["find_issue"]), null);
  assert.equal(db.getToolFromDb("tracker")?.allowed_tools, "find_*");
  assert.equal((await config()).agent["build-tracker"].tools["tracker_find_*"], true);
  // A custom agent cannot call a method hidden by the server's allowlist.
  const agentDir = join(repo.dir, ".opencode/agents");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "custom.md"),
    "---\npermission:\n  tracker_*: deny\n  tracker_edit_issue: allow\n  scheduler_*: deny\n---\nReview.");
  steps.push({ tool: "tracker_edit_issue", args: {} }, "Access denied");
  const denied = await askQuestion({ sessionId, ctx, repo, question: "Edit", agent: "custom", tools: ["tracker"] });
  assert.equal(denied.text, "Access denied");
  assert.ok(!names(requests.at(-1)!).includes("tracker_edit_issue"));
  assert.ok(!names(requests.at(-1)!).includes("tracker_find_issue"));
  assert.ok(!names(requests.at(-1)!).some(name => name.startsWith("scheduler_")));
  assert.deepEqual(checklist.save([])?.selected, []);
  assert.deepEqual((await modal()).checked, []);
  assert.equal((await config()).mcp.tracker, undefined);
  steps.push("No methods");
  await askQuestion({ sessionId, ctx, repo, question: "Check", tools: ["tracker"] });
  assert.ok(!names(requests.at(-1)!).some(n => n.startsWith("tracker_")));
  (await modal()).save(["find_issue"]);
  assert.equal((await config()).agent["build-tracker"].tools.tracker_find_issue, true);
  db.setToolEnabled("tracker", false);
  steps.push("Disabled");
  await askQuestion({ sessionId, ctx, repo, question: "Check", tools: ["tracker"] });
  assert.ok(!names(requests.at(-1)!).includes("tracker_find_issue"));
  db.setToolEnabled("tracker", true);
  (await modal()).save(["find_issue", "edit_issue"]);
  assert.equal(db.getToolFromDb("tracker")?.allowed_tools, null);
  const job = newHarnessSession("job", "room", "job-test");
  steps.push("No writes");
  await askQuestion({ sessionId: job, repo, question: "Observe" });
  assert.deepEqual(names(requests.at(-1)!).filter(n => n.startsWith("tracker_")), ["tracker_find_issue"]);
  db.setChannelTools("room", "room", []);
  steps.push("Revoked");
  await askQuestion({ sessionId, ctx, repo, question: "Check", tools: ["tracker"] });
  assert.ok(!names(requests.at(-1)!).includes("tracker_find_issue"));
  assert.deepEqual(calls, [
    "Bearer test-key-one/find_issue", ...Array(6).fill("Bearer test-key-two/find_issue"),
  ]);
  // A provider-safe alias must still use the real method for policy, execution and reporting.
  methods.push("find.issue");
  reply = "text";
  db.setChannelTools("room", "room", ["tracker"]);
  db.setToolAllowedTools("tracker", ["find.issue"]);
  assert.deepEqual((await modal()).checked, ["find.issue"]);
  let alias = "";
  steps.push(body => {
    alias = names(body).find(n => n.startsWith("tracker_")) ?? "";
    return { tool: alias, args: {} };
  }, "Found");
  const analytics = { channelId: "room", userId: ctx.requester.id };
  const found = await askQuestion({ sessionId, ctx, repo, question: "Dotted lookup", analytics });
  assert.equal(found.text, "Found");
  assert.match(alias, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(alias, "tracker_find_issue");
  assert.equal(calls.at(-1), "Bearer test-key-two/find.issue");
  const logged = db.getDb().prepare("SELECT tools_used FROM turns WHERE session_id=? ORDER BY id DESC LIMIT 1")
    .pluck().get(sessionId) as string;
  assert.deepEqual(JSON.parse(logged), [{ name: "tracker_find.issue", calls: 1 }]);
  const count = calls.length;
  db.setToolAllowedTools("tracker", ["find_issue"]);
  steps.push({ tool: alias, args: {} }, "Denied");
  await askQuestion({ sessionId, ctx, repo, question: "Old alias" });
  assert.ok(!names(requests.at(-1)!).includes(alias));
  assert.equal(calls.length, count);
});

async function reviewedService(t: TestContext) {
  const calls: string[] = [];
  let discoveries = 0;
  const app = createMcpExpressApp();
  app.post("/mcp", async (req, res) => {
    if (req.body.method === "tools/list") discoveries++;
    const mcp = new McpServer({ name: "reviewed", version: "1" });
    const methods = {
      ListTeams: { readOnlyHint: true }, whoami: undefined, OtherRead: { readOnlyHint: true },
      Edit: { readOnlyHint: false }, Delete: { readOnlyHint: true, destructiveHint: true },
    };
    for (const [name, annotations] of Object.entries(methods)) {
      mcp.registerTool(name, { inputSchema: {}, annotations }, async () => {
        calls.push(name);
        return { content: [{ type: "text", text: "synthetic response" }] };
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    res.on("close", () => { void mcp.close(); });
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.sendStatus(405); });
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
    db.removeTool("reviewed");
    db.clearChannelTools("room");
    delete process.env.FIXTURE_BEARER;
    delete process.env.HARNESS_QA_READ_TOOLS;
    delete process.env.HARNESS_PLANNING_READ_TOOLS;
    process.env.HARNESS_READ_ONLY = "0";
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
  db.upsertTool({ name: "reviewed", description: "Fixture", instruction: "Use the reviewed directory",
    mcpType: "remote", mcpUrl, envVar: "FIXTURE_BEARER" });
  process.env.FIXTURE_BEARER = "synthetic-only";
  db.setChannelTools("room", "room", ["reviewed"]);
  return { app, calls, discoveries: () => discoveries, mcpUrl };
}

test("Slack can register, restrict and revoke an ad hoc MCP server in an existing Harness thread", async t => {
  const { calls, mcpUrl } = await reviewedService(t);
  const { processIncoming } = await import("../../src/handlers/shared.js");
  const { setRole, removeRole } = await import("../../src/db/permissions.js");
  const { fetchThreadContext, fetchLinkedThreads } = await import("../../src/utils/slack-context.js");
  const channelId = "D881", userId = "U881", threadTs = "1741234567.000001";
  const messages = [{ user: userId, ts: threadTs, text: "ordinary question" }];
  const posted: string[] = [];
  const updates: string[] = [];
  const client = {
    users: { async info() { return { user: { name: "Tester" } }; } },
    conversations: { async info() { return {}; }, async replies() { return { messages }; } },
    chat: {
      async postMessage({ text }: { text: string }) {
        posted.push(text);
        return { ok: true, ts: "1741234568." + String(posted.length).padStart(6, "0") };
      },
      async update({ text }: { text: string }) { updates.push(text); return { ok: true }; },
    },
  } as unknown as Parameters<typeof processIncoming>[0]["client"];
  const send = async (text: string) => {
    const eventTs = "1741234567." + String(messages.length + 1).padStart(6, "0");
    messages.push({ user: userId, ts: eventTs, text: "<@UBOT> " + text });
    await processIncoming({ channelId, userId, threadTs, eventTs, text, client, files: [], isThread: true,
      channelType: "dm", botUserId: "UBOT", teamId: "T1" });
  };
  setRole(userId, "admin", "fixture");
  t.after(() => { removeRole(userId); db.removeTool("directory"); db.clearChannelTools(channelId); });
  const ask = async () => {
    const reply = "Checked " + messages.length;
    steps.push(reply);
    await send("Check the directory");
    assert.equal(updates.at(-1), reply);
    return names(requests.at(-1)!).filter(name => name.startsWith("directory_"));
  };
  assert.deepEqual(await ask(), []);
  const before = requests.length;
  for (const input of ["tool add directory", "Team directory", "Use directory for teams", "remote",
    mcpUrl, "api-key"]) await send(input);
  assert.match(posted.at(-1)!, /Shared account.*scheduled jobs.*\nIn a DM/);
  for (const input of ["tool set-key directory synthetic-key-781", "tool allow directory ListTeams",
    "config set tools directory", "tool list"]) await send(input);
  assert.match(posted.at(-1)!, /credentials are shared/);
  assert.equal(requests.length, before);
  assert.equal(db.getToolKey(db.getToolFromDb("directory")!), "synthetic-key-781");
  assert.doesNotMatch(JSON.stringify(posted), /synthetic-key-781/);
  messages.push({ user: userId, ts: "1741234567.900001", text: "<@UOLD> tool auth-code directory secret-code state" });
  messages.push({ user: userId, ts: "1741234567.900002", text: "tool set-client directory client secret-client" });
  for (const text of [(await fetchThreadContext(client, channelId, threadTs, "next")).text,
    await fetchLinkedThreads(client, "<https://test.slack.com/archives/D881/p1741234567000001>",
      { channelId, channelType: "dm", userId })]) {
    assert.match(text!, /ordinary question/);
    assert.doesNotMatch(text!, /synthetic-key-781|secret-code|secret-client|127\.0\.0\.1/);
  }
  steps.push({ tool: "directory_ListTeams", args: {} });
  assert.deepEqual(await ask(), ["directory_ListTeams"]);
  assert.deepEqual(calls, ["ListTeams"]);
  assert.match(JSON.stringify(requests.at(-1)), /Use directory for teams/);
  await send("tool disable directory");
  assert.deepEqual(await ask(), []);
  await send("tool enable directory");
  assert.deepEqual(await ask(), ["directory_ListTeams"]);
  db.setSurfaceTools("slack", ["directory", "reviewed"]);
  t.after(() => { db.clearSurfaceTools("slack"); });
  await send("tool remove directory");
  assert.deepEqual(db.getSurfaceTools("slack"), ["reviewed"]);
  assert.deepEqual(db.getEffectiveTools("slack", channelId), []);
  db.upsertTool({ name: "directory", description: "Replacement", instruction: "Replacement instructions",
    mcpType: "remote", mcpUrl, envVar: "FIXTURE_BEARER" });
  assert.deepEqual(await ask(), []);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Replacement instructions/);
  assert.doesNotMatch(JSON.stringify(requests), /synthetic-key-781|secret-code|secret-client/);
  assert.deepEqual(db.getDb().prepare("SELECT COUNT(*), COUNT(DISTINCT session_id) FROM turns WHERE channel_id=?")
    .raw().get(channelId), [5, 1]);
});

test("Slack MCP buttons require a current admin and a fresh server configuration", async t => {
  const { registerToolActions } = await import("../../src/handlers/tool-actions.js");
  const { Action } = await import("../../src/constants.js");
  const { app: server, discoveries, mcpUrl } = await reviewedService(t);
  const user = "U_MANAGER";
  t.after(() => { db.removeRole(user); });
  const app = new bolt.App({ signingSecret: "fixture", authorize: async () => ({
    botToken: "xoxb-fixture", botId: "BOT", botUserId: "UBOT",
  }) });
  type Modal = { callback_id: string; private_metadata: string };
  const modals: Modal[] = [];
  const replies: string[] = [];
  const chat = { async postMessage({ text }: { text: string }) { replies.push(text); return { ok: true }; } };
  app.use(async ({ client, next }) => {
    Object.assign(client.chat, chat);
    Object.assign(client.views, {
      async open({ view }: { view: Modal }) { modals.push(view); return { view: { id: "V" } }; },
      async update({ view }: { view: Modal }) { modals.push(view); return {}; },
    });
    Object.assign(client.conversations, { async open() { return {}; } });
    await next();
  });
  registerToolActions(app);
  const dispatch = async (body: object) => {
    let acks = 0;
    await app.processEvent({ body: { team: { id: "T" }, api_app_id: "A", user: { id: user }, ...body },
      ack: async () => { acks++; } });
    assert.equal(acks, 1);
  };
  const click = (action_id: string, value = "reviewed") => dispatch({ type: "block_actions", trigger_id: "trigger", view: { id: "V" },
    channel: { id: "room" }, message: { ts: "144.000001" },
    actions: [{ type: "button", action_id, value, block_id: "B", action_ts: "144.000002" }] });
  const save = (view: Modal) => dispatch({ type: "view_submission", view: { ...view,
    state: { values: { tools_0: { sel: { selected_options: [{ value: "ListTeams" }] } } } } } });
  await click(Action.TOOL_CONFIGURE);
  await click(Action.TOOL_CONFIGURE_RETRY);
  assert.equal(modals.length, 0);
  assert.equal(discoveries(), 0);
  db.setRole(user, "admin", "fixture");
  await click(Action.TOOL_CONFIGURE);
  const original = modals.at(-1)!;
  assert.equal(discoveries(), 1);
  db.removeRole(user);
  await save(original);
  assert.equal(db.getToolFromDb("reviewed")?.allowed_tools, null);
  db.setRole(user, "admin", "fixture");
  db.removeTool("reviewed");
  db.upsertTool({ name: "reviewed", description: "New service", instruction: "New",
    mcpType: "remote", mcpUrl, envVar: "FIXTURE_BEARER" });
  db.setToolAllowedTools("reviewed", []);
  await save(original);
  assert.equal(db.getToolFromDb("reviewed")?.allowed_tools, "[]");
  await click(Action.TOOL_CONFIGURE);
  await save(modals.at(-1)!);
  assert.equal(db.getToolFromDb("reviewed")?.allowed_tools, "ListTeams");

  await t.test("a matching OAuth callback authorizes one server exactly once", async t => {
    const { handleToolCommand, advanceToolAdd } = await import("../../src/handlers/tool-commands.js");
    const { MCPOAuthProvider } = await import("../../src/mcp/oauth-provider.js");
    const issuer = new URL("/", mcpUrl).href;
    const exchanges: URLSearchParams[] = [];
    server.get("/.well-known/oauth-authorization-server", (_req, res) => {
      res.json({ issuer, authorization_endpoint: issuer + "auth", token_endpoint: issuer + "token",
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"] });
    });
    server.post("/token", async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      exchanges.push(new URLSearchParams(body));
      res.json({ token_type: "Bearer", access_token: "fixture-login", expires_in: 3600 });
    });
    const definition = { name: "oauth-fixture", description: "OAuth", instruction: "Check accounts",
      mcpType: "remote", mcpUrl, authType: "oauth" } as const;
    t.after(() => { db.removeTool(definition.name); });
    const client = { chat } as unknown as Parameters<typeof handleToolCommand>[4];
    const command = (text: string) => handleToolCommand(text, "D_MANAGER", user, "144.000001", client);
    // A provider without dynamic registration must never prompt for a raw secret in a channel.
    await handleToolCommand("tool add oauth-fixture", "room", user, "144.000001", client);
    const advance = (text: string) => advanceToolAdd("room", user, text, client, "144.000001", "144.000002");
    for (const input of [definition.description, definition.instruction, "remote", mcpUrl]) await advance(input);
    assert.match((await advance("oauth"))!, /DM with me.*set-client/);
    assert.equal(await advance("ordinary message"), null);
    await command("tool set-client oauth-fixture public-fixture");
    await command("tool auth oauth-fixture");
    assert.match(replies.at(-1)!, /Shared account.*scheduled jobs/);
    const link = replies.at(-1)?.match(/<(http:\/\/127\.0\.0\.1:[^|]+)\|/)?.[1];
    assert.ok(link, replies.at(-1));
    const state = new URL(link).searchParams.get("state");
    assert.ok(state);
    await click(Action.OAUTH_COMPLETE, definition.name);
    const login = modals.at(-1)!;
    const submit = (value: string) => dispatch({ type: "view_submission", view: { ...login, state: { values: {
      code_block: { code_input: { value: "fixture-code" } }, state_block: { state_input: { value } },
    } } } });
    db.removeRole(user);
    await submit(state);
    db.setRole(user, "admin", "fixture");
    await submit("different-login");
    assert.equal(exchanges.length, 0);
    await submit(state);
    await submit(state);
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0].get("code"), "fixture-code");
    assert.ok(exchanges[0].get("code_verifier"));
    assert.equal(db.getOAuthAccessToken(definition.name)?.accessToken, "fixture-login");

    const oldLogin = new MCPOAuthProvider(definition.name);
    const pending = oldLogin.state();
    await oldLogin.saveCodeVerifier("old-verifier");
    db.removeTool(definition.name);
    db.upsertTool(definition);
    assert.equal(db.takeOAuthVerifier(definition.name, pending), undefined);
    await assert.rejects(oldLogin.saveTokens({ access_token: "late", token_type: "Bearer" }), /registration changed/);
    assert.equal(db.getOAuthAccessToken(definition.name), undefined);
  });
});

test("MCP capabilities follow the exact server and refresh their instructions between turns", async t => {
  const { calls, mcpUrl } = await reviewedService(t);
  db.upsertTool({ name: "reviewed_team", description: "Team", instruction: "Use the team directory",
    mcpType: "remote", mcpUrl, envVar: "FIXTURE_BEARER" });
  t.after(() => { db.removeTool("reviewed_team"); });
  db.setChannelTools("room", "room", ["reviewed", "reviewed_team"]);
  db.setToolAllowedTools("reviewed", ["missing_method"]);
  db.setToolAllowedTools("reviewed_team", ["ListTeams"]);
  const threadKey = "capability-grants";
  const { sessionId } = await db.getOrCreateSession(threadKey, "room");
  const analytics = { userId: "U123", channelId: "room", threadKey };
  const ask = async (isNewSession: boolean, tool: string) => {
    steps.push({ tool, args: {} }, "Checked");
    const result = await askQuestion({ sessionId, ctx, repo, question: "Check", isNewSession, analytics });
    assert.equal(result.text, "Checked");
    const request = requests.at(-1)!;
    assert.deepEqual(names(request).filter(n => n.startsWith("reviewed_")), [tool]);
    return JSON.stringify(request.messages);
  };
  const first = await ask(true, "reviewed_team_ListTeams");
  assert.doesNotMatch(first, /Use the reviewed directory/);
  assert.equal(first.match(/Use the team directory/g)?.length, 1);
  db.setChannelTools("room", "room", ["reviewed"]);
  db.setToolAllowedTools("reviewed", ["whoami"]);
  const second = await ask(false, "reviewed_whoami");
  assert.doesNotMatch(second, /Use the team directory/);
  assert.equal(second.match(/Use the reviewed directory/g)?.length, 1);
  assert.deepEqual(calls, ["ListTeams", "whoami"]);
  assert.deepEqual(db.getDb().prepare("SELECT tools_enabled FROM turns WHERE thread_key=? ORDER BY rowid").all(threadKey),
    [{ tools_enabled: "reviewed_team" }, { tools_enabled: "reviewed" }]);
});

test("read-only Q&A exposes only reviewed MCP reads, preserving case, channel and registry restrictions", async t => {
  const { calls, discoveries } = await reviewedService(t);
  const { sessionId } = await db.getOrCreateSession("mcp-review", "room");
  async function check(expected: string[], id = sessionId) {
    steps.push("Checked");
    const result = await askQuestion({ sessionId: id, ctx, repo, question: "Check tools" });
    assert.equal(result.text, "Checked");
    const offered = names(requests.at(-1)!);
    assert.deepEqual(offered.filter(n => n.startsWith("reviewed_")).sort(), expected);
    assert.ok(!offered.some(n => n.startsWith("scheduler_") || n === "knowledge_save_memory"));
  }
  process.env.HARNESS_READ_ONLY = "1";
  await check([]);
  process.env.HARNESS_QA_READ_TOOLS = "different:ListTeams,reviewed:*";
  await check([]);
  assert.equal(discoveries(), 0);
  process.env.HARNESS_QA_READ_TOOLS = "reviewed:ListTeams, reviewed:whoami,reviewed:Edit,reviewed:Delete";
  steps.push({ tool: "reviewed_ListTeams", args: {} }, { tool: "reviewed_Edit", args: {} });
  await check(["reviewed_ListTeams", "reviewed_whoami"]);
  assert.deepEqual(calls, ["ListTeams"]);
  await check([], newHarnessSession("job", "room", "mcp-review-job"));
  assert.equal(discoveries(), 1);
  process.env.HARNESS_READ_ONLY = "0";
  db.setToolAllowedTools("reviewed", ["whoami"]);
  await check(["reviewed_whoami"]);
  db.setChannelTools("room", "room", []);
  await check([]);
  assert.equal(discoveries(), 2);
});

test("ticket enrichment and planning use read methods before approval, even for a direct write request", async t => {
  const { calls, discoveries } = await reviewedService(t);
  const { enrichContextForCoding } = await import("../../src/agents/client.js");
  const thread = "plan-mcp";
  const sessionId = newHarnessSession("coding", "room", thread);
  db.saveCodingSession({ threadKey: thread, userId: "U123", channelId: "room", repoName: repo.name,
    worktreePath: repo.dir, branch: "fixture", port: 0 });
  db.updateCodingSessionOpencode(thread, sessionId);
  db.updateCodingSessionStatus(thread, "planning");
  t.after(() => { db.deleteCodingSession(thread); });
  const call = (method: string) => ({ tool: "reviewed_" + method, args: {} });
  const offered = () => names(requests.at(-1)!).filter(n => n.startsWith("reviewed_")).sort();
  const run = (mode: "planning" | "code") => askQuestion({ sessionId, ctx, repo, question: "Review", mode, agent: "code" });
  steps.push(call("Edit"), call("ListTeams"), "Read the team");
  assert.match(await enrichContextForCoding("Investigate ENG-123", "room"), /Read the team/);
  assert.deepEqual(calls, ["ListTeams"]);
  assert.deepEqual(offered(), ["reviewed_ListTeams", "reviewed_OtherRead"]);

  // A read exception for a legacy method cannot authorize an explicit write.
  process.env.HARNESS_PLANNING_READ_TOOLS = "reviewed:whoami,reviewed:Edit,reviewed:Delete";
  steps.push(call("Delete"), call("whoami"), "Draft");
  assert.equal((await run("planning")).text, "Draft");
  assert.deepEqual(calls, ["ListTeams", "whoami"]);
  assert.deepEqual(offered(), ["reviewed_ListTeams", "reviewed_OtherRead", "reviewed_whoami"]);
  assert.ok(!names(requests.at(-1)!).some(n => n.startsWith("scheduler_") || n === "knowledge_save_memory"));
  process.env.HARNESS_PLANNING_READ_TOOLS = "reviewed:*,reviewed:WhoAmI,wrong:whoami";
  steps.push("Another draft");
  await run("planning");
  assert.deepEqual(offered(), ["reviewed_ListTeams", "reviewed_OtherRead"]);
  process.env.HARNESS_READ_ONLY = "1";
  process.env.HARNESS_PLANNING_READ_TOOLS = "reviewed:whoami";
  steps.push("Isolated");
  await run("planning");
  assert.deepEqual(offered(), []);
  assert.equal(discoveries(), 3);
  process.env.HARNESS_READ_ONLY = "0";
  db.updateCodingSessionStatus(thread, "active");
  steps.push(call("Edit"), "Approved");
  assert.equal((await run("code")).text, "Approved");
  assert.deepEqual(calls, ["ListTeams", "whoami", "Edit"]);
});

test("coding MCP calls recheck phase and profile before dispatching changes", async t => {
  const { calls } = await reviewedService(t);
  const thread = "revoked-mcp";
  const sessionId = newHarnessSession("coding", "room", thread);
  const directory = join(tmp, "revoked-mcp");
  const agents = join(directory, ".opencode/agents");
  mkdirSync(agents, { recursive: true });
  const file = join(agents, "reviewer.md");
  const allow = () => writeFileSync(file, "---\npermission:\n  reviewed_Edit: allow\n---\nReview tickets.");
  allow();
  db.saveCodingSession({ threadKey: thread, userId: "U123", channelId: "room", repoName: repo.name,
    worktreePath: directory, agent: "reviewer", branch: "fixture", port: 0 });
  db.updateCodingSessionOpencode(thread, sessionId);
  db.updateCodingSessionStatus(thread, "active");
  t.after(() => { db.deleteCodingSession(thread); });
  const edit = { tool: "reviewed_Edit", args: {} };
  const run = () => askQuestion({ sessionId, ctx, repo: { ...repo, dir: directory }, mode: "code",
    agent: "reviewer", question: "Update the issue" });
  steps.push(() => {
    db.updateCodingSessionStatus(thread, "suspended");
    return edit;
  }, "Suspended");
  await assert.rejects(run(), /phase/);
  assert.deepEqual(calls, []);
  db.updateCodingSessionStatus(thread, "active");
  steps.push(() => {
    writeFileSync(file, "---\npermission:\n  reviewed_Edit: deny\n---\nRead only.");
    return edit;
  }, "Denied");
  assert.equal((await run()).text, "Denied");
  assert.deepEqual(calls, []);
  assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /outside the permitted scope/);
  allow();
  steps.push(edit, "Applied");
  assert.equal((await run()).text, "Applied");
  assert.deepEqual(calls, ["Edit"]);
});

test("a final-step tool request cannot edit a ticket or file, repeat inference or replace the saved answer", async t => {
  const { calls } = await reviewedService(t);
  const thread = "final-step-coding";
  const dir = join(tmp, thread);
  const profiles = join(dir, ".opencode/agents");
  mkdirSync(profiles, { recursive: true });
  writeFileSync(join(profiles, "bounded.md"), "---\nmaxSteps: 1\n---\nCheck the draft.");
  const sessionId = newHarnessSession("coding", "room", thread);
  db.saveCodingSession({ threadKey: thread, userId: "U123", channelId: "room", repoName: repo.name,
    worktreePath: dir, agent: "bounded", branch: "fixture", port: 0 });
  db.updateCodingSessionOpencode(thread, sessionId);
  db.updateCodingSessionStatus(thread, "active");
  t.after(() => { db.deleteCodingSession(thread); });
  const run = () => askQuestion({ sessionId, ctx, repo: { ...repo, dir }, question: "Check", mode: "code",
    agent: "bounded", analytics: { channelId: "room", userId: ctx.requester.id } });
  steps.push("Prior approval");
  assert.equal((await run()).text, "Prior approval");
  const saved = bindingFor(sessionId).revision;
  for (const action of [{ tool: "reviewed_Edit", args: {} },
    { tool: "write_file", args: { path: "late.txt", content: "late edit" } }]) {
    const before = requests.length;
    steps.push(action);
    const result = await run();
    assert.equal(result.failed, true);
    assert.match(result.text, /step limit/);
    assert.equal(requests.length, before + 1);
    assert.equal(bindingFor(sessionId).revision, saved);
    assert.deepEqual(calls, []);
    assert.ok(!existsSync(join(dir, "late.txt")));
  }
  const totals = db.getDb().prepare("SELECT SUM(step_count) steps, SUM(input_tokens) inputs FROM turns WHERE session_id=?")
    .get(sessionId);
  assert.deepEqual(totals, { steps: 3, inputs: 36 });
});

test("legacy SSE carries OAuth on both requests and rejects expiry, revocation and allowlist changes mid-turn", async t => {
  const { connectTools } = await import("../../src/agents/mcp.js");
  const oauth = await import("../../src/db/oauth.js");
  const app = createMcpExpressApp();
  let transport: SSEServerTransport;
  let invoked = 0;
  const headers: string[] = [];
  app.post("/events", (_req, res) => { res.sendStatus(405); });
  app.get("/events", async (req, res) => {
    headers.push(req.headers.authorization ?? "");
    const mcp = new McpServer({ name: "legacy", version: "1" });
    mcp.registerTool("lookup", { inputSchema: {} }, async () => {
      invoked++;
      return { content: [{ type: "text", text: "fixture" }] };
    });
    transport = new SSEServerTransport("/messages", res);
    await mcp.connect(transport);
  });
  app.post("/messages", async (req, res) => {
    headers.push(req.headers.authorization ?? "");
    await transport.handlePostMessage(req, res, req.body);
  });
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
    oauth.clearOAuthState("legacy");
    db.removeTool("legacy");
    db.clearChannelTools("room");
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  db.upsertTool({ name: "legacy", description: "Legacy", instruction: "Search",
    mcpType: "remote", authType: "oauth", mcpUrl: `http://127.0.0.1:${address.port}/events` });
  db.setChannelTools("room", "room", ["legacy"]);
  const credentials = { accessToken: "fixture-legacy", accessTokenIv: "", accessTokenTag: "" };
  oauth.upsertOAuthTokens("legacy", credentials);
  const tools = await connectTools({ purpose: "qa", scope: "room", surface: "slack", thread: "sse", committed: 0,
    scheduler: false, memoryWrite: false, tools: ["legacy"] }, new AbortController().signal);
  try {
    const lookup = () => tools.call("legacy_lookup", {});
    await lookup();
    assert.ok(headers.length >= 4 && headers.every(h => h === "Bearer fixture-legacy"));
    oauth.upsertOAuthTokens("legacy", { ...credentials, expiryDate: 1 });
    await assert.rejects(lookup(), /Authorization/);
    oauth.clearOAuthTokens("legacy");
    await assert.rejects(lookup(), /Authorization/);
    oauth.upsertOAuthTokens("legacy", credentials);
    db.setToolAllowedTools("legacy", ["other"]);
    await assert.rejects(lookup(), /Access changed/);
    db.setToolAllowedTools("legacy", null);
    // Restoring access must not resurrect a connection made before revocation.
    await assert.rejects(lookup(), /Access changed/);
    assert.equal(invoked, 1);
  } finally {
    await tools.close();
  }
});
