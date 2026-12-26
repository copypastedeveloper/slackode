/** Each test file runs in its own process with a temporary checkout, databases and scripted local model. */
import { before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ConversationContext } from "../../src/conversation-context.js";

const tmp = mkdtempSync(join(tmpdir(), "slackode-harness-"));
const repo = { name: "demo", dir: join(tmp, "demo"), isDefault: true };
// Production startup copies the bot's OpenCode instructions into the checkout.
mkdirSync(join(repo.dir, ".opencode/rules"), { recursive: true });
copyFileSync(".opencode/rules/system.md", join(repo.dir, ".opencode/rules/system.md"));
Object.assign(process.env, {
  BASE_CONFIG_PATH: resolve("opencode.json"),
  SESSIONS_DB_PATH: join(tmp, "sessions.db"), HARNESS_DB_PATH: join(tmp, "history.db"),
  AGENT_RUNTIME: "harness", HARNESS_READ_ONLY: "0", PROVIDER: "openai", MODEL: "replay",
  JOBS_MODEL: "cheap-model", OPENAI_API_KEY: "fixture", LANCE_DIR: join(tmp, "vectors"),
  GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  HF_CACHE_DIR: join(tmp, "hf"), HARNESS_COMPACT_TOKENS: "100000", HARNESS_SCOPES: "",
});
delete process.env.HARNESS_COMMAND_IMAGE;
delete process.env.HARNESS_DOCKER_CONTEXTS;
delete process.env.HARNESS_CODING_RECOVERY;
delete process.env.HARNESS_QA_READ_TOOLS;
delete process.env.HARNESS_PLANNING_READ_TOOLS;
delete process.env.HARNESS_PROFILE_MODELS;
const { closeIdleWorkers } = await import("../../src/agents/python.js");
const { closeBuiltins } = await import("../../src/agents/mcp.js");
const db = await import("../../src/sessions.js");
const { slackThreadKey, migrateSlackThreads } = await import("../../src/db/slack-threads.js");
const { askQuestion, askForShorterResponse } = await import("../../src/agents/client.js");
const { newHarnessSession, needsOpenCode, bindingFor, reserveHistory, markCommitted } =
  await import("../../src/agents/runtime.js");
const { runTurn, stopThread } = await import("../../src/surfaces/run-turn.js");
const ctx: ConversationContext = {
  surface: { name: "Slack", messageNoun: "messages", formattingRules: [] },
  requester: { id: "U123", name: "Taylor" }, place: { id: "room", name: "demo", label: "Channel" },
  threadId: "123.000",
};

export type Body = { model: string; stream?: boolean; messages: { role: string; content: unknown }[];
  temperature?: number; top_p?: number; reasoning_effort?: string;
  tool_choice?: string;
  tools?: { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[] };
type Action = string | { tool: string; args: object };
type Step = Action | { pauseAfter: string } | { unmetered: string } | ((body: Body) => void | Action | Promise<string>);
const steps: Step[] = [];
const requests: Body[] = [];
const authorizations: (string | undefined)[] = [];
const names = (body: Body) => body.tools?.map(t => t.function.name) ?? [];
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw) as Body;
  requests.push(body);
  authorizations.push(req.headers.authorization);
  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ id: "fixture", model: body.model, created: 1, object: "chat.completion",
      usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 },
      choices: [{ index: 0, message: { role: "assistant", content: "Summary of the previous interaction" }, finish_reason: "stop" }],
    }));
  }
  const next = steps.shift();
  if (!next) return res.writeHead(400).end();
  const step = typeof next === "function" ? await next(body) : next;
  if (step === undefined) return;
  const pause = typeof step === "object" && "pauseAfter" in step;
  const unmetered = typeof step === "object" && "unmetered" in step;
  const call = typeof step !== "string" && "tool" in step;
  const delta = call ? { tool_calls: [{ index: 0, type: "function", id: "t" + requests.length,
    function: { name: step.tool, arguments: JSON.stringify(step.args) } }] } :
    { content: pause ? step.pauseAfter : unmetered ? step.unmetered : step };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta: object, finish_reason: string | null) => res.write("data: " + JSON.stringify({
    id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: body.model,
    usage: finish_reason && !unmetered ? { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } : undefined,
    choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n");
  chunk({ role: "assistant", ...delta }, null);
  if (pause) return;
  chunk({}, call ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
});
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  process.env.HARNESS_OPENAI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  assert.equal(db.getDb().name, process.env.SESSIONS_DB_PATH);
  assert.ok(needsOpenCode() === false);
  db.upsertRepo(repo.name, "https://example.invalid/fixture", repo.dir, true);
  db.getDb().exec(`INSERT INTO memories(content,scope,scope_key,created_by) VALUES
    ('allowed-memory','repo','demo','fixture'), ('foreign-memory','repo','other','fixture')`);
});
afterEach(() => { steps.length = 0; });
after(async () => {
  await closeIdleWorkers();
  await closeBuiltins();
  server.closeAllConnections();
  server.close();
  db.closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

export {
  tmp, repo, db, ctx, names, steps, requests, authorizations,
  closeIdleWorkers, slackThreadKey, migrateSlackThreads, askQuestion, askForShorterResponse,
  newHarnessSession, bindingFor, reserveHistory, markCommitted, runTurn, stopThread,
};
