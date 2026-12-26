/** Real worktree, isolated Docker commands and an offline Opus ConverseStream endpoint. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ConversationContext } from "../../src/conversation-context.js";

const { respond, model } = await import(new URL("./bedrock.mjs", import.meta.url).href);
const ctx: ConversationContext = {
  surface: { name: "Slack", messageNoun: "messages", formattingRules: [] },
  requester: { id: "U123", name: "Taylor" }, place: { id: "room", name: "demo", label: "Channel" },
};

function transport() {
  const requests: { spec: string; result: string }[] = [];
  const calls: { name: string; args: object }[] = [];
  let failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(decodeURIComponent(req.url!).split("?")[0], "/model/" + model + "/converse-stream");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { toolConfig, messages } = JSON.parse(raw);
      const bash = toolConfig.tools.find((t: { toolSpec?: { name: string } }) => t.toolSpec?.name === "bash");
      assert.ok(bash);
      // A generated binary or serialized source should never be sent back on
      // the tool turn or another turn after reloading the conversation.
      assert.doesNotMatch(raw, /RFJBRlQK|AP8f|"outputs"/);
      requests.push({ spec: JSON.stringify(bash), result: JSON.stringify(messages.at(-1)) });
      const call = calls.shift();
      if (call) return respond(res, call, true);
      assert.match(raw, /fixture-signature/);
      return respond(res, "Finished");
    } catch (err) {
      failure = err;
      res.writeHead(400).end();
    }
  });
  return { server, requests, calls, verify() { if (failure) throw failure; } };
}

test("approved Bash outputs reach the next sandbox, the worktree and the diff without exposing file bytes",
  { skip: process.env.HARNESS_TEST_COMMANDS !== "1", timeout: 60_000 }, async t => {
    const { server, calls, requests, verify } = transport();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const tmp = mkdtempSync(join(tmpdir(), "harness-outputs-"));
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    });
    Object.assign(process.env, {
      SESSIONS_DB_PATH: join(tmp, "sessions.db"), HARNESS_DB_PATH: join(tmp, "history.db"),
      LANCE_DIR: join(tmp, "vectors"), HF_CACHE_DIR: join(tmp, "hf"),
      AGENT_RUNTIME: "harness", HARNESS_CODING_RECOVERY: "0", PROVIDER: "amazon-bedrock", MODEL: model, HARNESS_OPENAI_BASE_URL: "",
      AWS_ACCESS_KEY_ID: "fixture", AWS_SECRET_ACCESS_KEY: "fixture", AWS_SESSION_TOKEN: "fixture",
      AWS_REGION: "us-east-1", AWS_DEFAULT_REGION: "us-east-1", AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null", AWS_PROFILE: "", AWS_BEARER_TOKEN_BEDROCK: "",
      AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "http://127.0.0.1:" + address.port,
      GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    });
    const db = await import("../../src/sessions.js");
    const { closeIdleWorkers } = await import("../../src/agents/python.js");
    const { closeBuiltins } = await import("../../src/agents/mcp.js");
    assert.equal(db.getDb().name, process.env.SESSIONS_DB_PATH);
    const coding = await import("../../src/coding-session.js");
    const dir = join(tmp, "generated");
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-b", "main");
    writeFileSync(join(dir, "source"), "draft\n", { mode: 0o755 });
    git("add", "source");
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-m", "Initial");
    git("remote", "add", "origin", dir);
    db.upsertRepo("generated", "https://example.invalid/generated", dir, false);
    const schema = join(tmp, "schema");
    mkdirSync(schema);
    writeFileSync(join(schema, "source"), "schema-v4");
    writeFileSync(join(schema, ".env"), "excluded");
    db.upsertRepo("schema", "https://example.invalid/schema", schema, false);
    const thread = "1700000000.800100";
    const session = await coding.createCodingSession(thread, "U123", "room", "code", undefined, "generated");
    const root = session.worktreePath;
    const source = join(root, "source");
    const bin = join(tmp, "command-bin");
    const oldPath = process.env.PATH;
    process.env.HARNESS_COMMAND_IMAGE = "slackode-commands:local";
    delete process.env.HARNESS_DOCKER_CONTEXTS;
    const run = async (command: string, persist?: string[], repo?: string) => {
      const start = requests.length;
      calls.push({ name: "bash", args: { command, persist, repo } });
      const answer = await coding.askCodingQuestion({ session: coding.getActiveCodingSession(thread)!, ctx, question: "Run" });
      verify();
      assert.equal(answer.text, "Finished");
      assert.equal(requests.length, start + 2);
      return { spec: requests[start].spec, result: requests[start + 1].result };
    };
    try {
      const plan = await run("echo premature > source", ["source"]);
      assert.doesNotMatch(plan.spec, /"persist"/);
      assert.match(plan.result, /approved coding sessions|extra|unexpected/i);
      assert.equal(readFileSync(source, "utf8"), "draft\n");
      const lookup = await run("test ! -e .env && cat source && echo changed > source", undefined, "schema");
      assert.match(lookup.spec, /"repo"/);
      assert.match(lookup.result, /schema-v4/);
      assert.equal(readFileSync(join(schema, "source"), "utf8"), "schema-v4");
      db.updateCodingSessionStatus(thread, db.SessionStatus.ACTIVE);
      const readonly = await run("echo changed > source", ["source"], "schema");
      assert.match(readonly.result, /outside the permitted scope/);
      assert.equal(readFileSync(source, "utf8"), "draft\n");
      assert.equal(readFileSync(join(schema, "source"), "utf8"), "schema-v4");
      const built = await run(
        "mkdir -p build && tr a-z A-Z < source > temp && mv temp source && " +
        "printf '\\000\\377\\037' > 'build/data file' && echo scratch > ignored && echo generated",
        ["source", "build/data file"]);
      assert.match(built.spec, /"persist"/);
      assert.match(built.result, /generated/);
      assert.match(built.result, /saved.*source.*build\/data file/);
      assert.doesNotMatch(built.result, /outputs|RFJBRlQK|AP8f/);
      assert.equal(readFileSync(source, "utf8"), "DRAFT\n");
      assert.ok(statSync(source).mode & 0o100);
      assert.deepEqual(readFileSync(join(root, "build/data file")), Buffer.from([0, 255, 31]));
      assert.equal(readFileSync(join(dir, "source"), "utf8"), "draft\n");
      assert.ok(!existsSync(join(root, "ignored")));
      assert.ok(coding.getCodingSessionDiff(thread)?.changedFiles.includes("source"));
      assert.match((await run("cat source", undefined, "schema")).result, /schema-v4/);
      assert.match((await run("cat source", undefined, "generated")).result, /DRAFT/);
      await closeIdleWorkers();
      const fresh = await run("test \"$(cat source)\" = DRAFT && test \"$(wc -c < 'build/data file')\" = 3 && echo recovered");
      assert.match(fresh.result, /recovered/);
      await run("echo incomplete > source; exit 17", ["source"]);
      assert.equal(readFileSync(source, "utf8"), "DRAFT\n");
      const linked = await run("echo changed > source && ln -s source link", ["source", "link"]);
      assert.match(linked.result, /regular file without links/);
      assert.equal(readFileSync(source, "utf8"), "DRAFT\n");
      assert.ok(!existsSync(join(root, "link")));
      const large = await run("truncate -s 8388609 source", ["source"]);
      assert.match(large.result, /8 MiB/);
      assert.equal(readFileSync(source, "utf8"), "DRAFT\n");

      // Change the draft after the worker has captured the requested paths but
      // before Docker reads its snapshot. No timer assumptions are needed.
      mkdirSync(bin);
      writeFileSync(join(bin, "docker"), '#!/bin/sh\nexport PATH="${PATH#*:}"\n' +
        'if [ "$1" = create ]; then echo newer > "$FIXTURE_SOURCE"; fi\nexec docker "$@"\n', { mode: 0o700 });
      process.env.PATH = bin + ":" + oldPath;
      process.env.FIXTURE_SOURCE = source;
      const stale = await run("echo out > other && echo stale > source", ["other", "source"]);
      assert.match(stale.result, /destination changed/);
      assert.equal(readFileSync(source, "utf8"), "newer\n");
      assert.ok(!existsSync(join(root, "other")));
      process.env.PATH = oldPath;
      symlinkSync(join(dir, "source"), join(root, "linked-source"));
      for (const name of ["linked-source", "../other", ".git/config", ".agents/credentials", "node_modules/secret"]) {
        const blocked = await run("echo blocked > source", ["source", name]);
        assert.match(blocked.result, /cannot be changed|does not allow|relative project/);
        assert.equal(readFileSync(source, "utf8"), "newer\n");
      }
      const agents = join(root, ".opencode/agents");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, "writer.md"),
        '---\npermission:\n  edit:\n    "*": deny\n    "build/*": allow\n---\nOnly update generated files.');
      db.updateCodingSessionAgent(thread, "writer");
      const denied = await run("echo changed > source", ["source"]);
      assert.match(denied.result, /profile does not allow/);
      assert.equal(readFileSync(source, "utf8"), "newer\n");
      const excluded = await run("echo secret > build/.env", ["build/.env"]);
      assert.match(excluded.result, /profile does not allow/);
      assert.ok(!existsSync(join(root, "build/.env")));
      const allowed = await run("echo refreshed > build/ok", ["build/ok"]);
      assert.match(allowed.result, /saved.*build\/ok/);
      assert.equal(readFileSync(join(root, "build/ok"), "utf8"), "refreshed\n");
      // The same wrapper now changes the selected profile while the command
      // runs. A previously valid destination must no longer be writable.
      process.env.PATH = bin + ":" + oldPath;
      process.env.FIXTURE_SOURCE = join(agents, "writer.md");
      writeFileSync(join(bin, "docker"), '#!/bin/sh\nexport PATH="${PATH#*:}"\n' +
        'if [ "$1" = start ]; then printf "%s\\n" "---" "permission:" "  edit: deny" "---" > "$FIXTURE_SOURCE"; fi\n' +
        'exec docker "$@"\n', { mode: 0o700 });
      const revoked = await run("echo revoked > build/ok", ["build/ok"]);
      assert.match(revoked.result, /outside the permitted scope/);
      assert.equal(readFileSync(join(root, "build/ok"), "utf8"), "refreshed\n");
    } finally {
      process.env.PATH = oldPath;
      delete process.env.FIXTURE_SOURCE;
      delete process.env.HARNESS_COMMAND_IMAGE;
      await coding.destroyCodingSession(thread);
      await closeIdleWorkers();
      await closeBuiltins();
      db.closeDb();
    }
  });
