import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  tmp, repo, db, ctx, steps, requests, askQuestion, newHarnessSession, type Body,
} from "./fixture.js";

test("Q&A and jobs can run Bash in a named checkout with isolated files and per-call authorization",
  { skip: !process.env.HARNESS_TEST_COMMANDS }, async () => {
    const primary = { name: "frontend", dir: join(tmp, "frontend"), isDefault: false };
    const other = { name: "backend", dir: join(tmp, "backend") };
    for (const item of [primary, other]) {
      mkdirSync(item.dir);
      db.upsertRepo(item.name, "https://example.invalid/" + item.name, item.dir, false);
      writeFileSync(join(item.dir, "contract"), "contract-for-" + item.name);
      writeFileSync(join(item.dir, ".env"), "private-config-data");
    }
    mkdirSync(join(primary.dir, ".opencode/agents"), { recursive: true });
    writeFileSync(join(primary.dir, ".opencode/agents/limited.md"),
      '---\npermission:\n  bash:\n    "*": deny\n    "cat contract": allow\n---\nDisplay the local contract.');
    const selection = { ...primary, otherRepos: [other] };
    // Match the scheduler's /tmp tree inside the otherwise read-only container.
    const scratch = mkdtempSync("/tmp/slackode-job-outputs-");
    process.env.HARNESS_COMMAND_IMAGE = "slackode-commands:local";
    const check = { tool: "bash", args: { repo: other.name, command: "cat contract" } };
    try {
      const sessionId = newHarnessSession("qa", "room", "bash-selection");
      const start = requests.length;
      steps.push({ tool: "bash", args: { repo: other.name, command:
        "test ! -e .env && test ! -e ../frontend && cat contract && echo changed > contract" } },
        { tool: "bash", args: { command: "cat contract" } }, "Compared");
      assert.equal((await askQuestion({ sessionId, ctx, repo: selection, question: "Compare contracts" })).text, "Compared");
      const bashSchema = (body: Body) => body.tools?.find(t => t.function.name === "bash")?.function.parameters?.properties;
      assert.deepEqual(Object.keys(bashSchema(requests[start]) ?? {}).sort(), ["command", "repo"]);
      assert.match(JSON.stringify(requests[start + 1].messages.at(-1)), /contract-for-backend/);
      assert.match(JSON.stringify(requests[start + 2].messages.at(-1)), /contract-for-frontend/);
      assert.equal(readFileSync(join(other.dir, "contract"), "utf8"), "contract-for-backend");
      const job = newHarnessSession("job", "room", "bash-selection-job");
      steps.push({ tool: "bash", args: { repo: other.name, command: 'cat contract > "$SCRATCH_DIR/contract"' } },
        { tool: "bash", args: { repo: primary.name, command: 'cat contract "$SCRATCH_DIR/contract"' } }, "Compared");
      assert.equal((await askQuestion({ sessionId: job, repo: selection, scratchDir: scratch,
        question: "Prepare comparison" })).text, "Compared");
      assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /contract-for-frontendcontract-for-backend/);
      for (const [i, selected] of ["../backend", repo.name, other.name, other.name].entries()) {
        const id = newHarnessSession("qa", "room", "bash-denied-" + i);
        steps.push(() => {
          if (i === 3) db.setRepoEnabled(other.name, false);
          return { ...check, args: { ...check.args, repo: selected } };
        }, "Refused");
        await askQuestion({ sessionId: id, ctx, repo: selection, question: "Check contract",
          agent: i === 2 ? "limited" : undefined });
        if (i === 2) assert.deepEqual(Object.keys(bashSchema(requests.at(-1)!) ?? {}), ["command"]);
        const last = JSON.stringify(requests.at(-1)!.messages.at(-1));
        assert.match(last, /outside the permitted scope/);
        assert.doesNotMatch(last, /contract-for-|private-config-data/);
      }
    } finally {
      db.setRepoEnabled(other.name, true);
      delete process.env.HARNESS_COMMAND_IMAGE;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

test("Bash gets a filtered, disposable snapshot without access to the source checkout",
  { skip: !process.env.HARNESS_TEST_COMMANDS }, async () => {
    process.env.HARNESS_COMMAND_IMAGE = "slackode-commands:local";
    const dir = join(repo.dir, "sample");
    mkdirSync(dir);
    writeFileSync(join(dir, ".env.test"), "private");
    writeFileSync(join(dir, "opencode.json"), "private");
    writeFileSync(join(dir, "test.txt"), "visible-314159");
    const { sessionId } = await db.getOrCreateSession("command", "room");
    try {
      const command = "test ! -e sample/.env.test && test ! -e sample/opencode.json && test ! -e .git " +
        "&& test -z \"$OPENAI_API_KEY\" && cat sample/test.txt && echo changed > sample/test.txt";
      steps.push({ tool: "bash", args: { command } }, "Inspected");
      const result = await askQuestion({ sessionId, ctx, repo, question: "Run command" });
      assert.equal(result.text, "Inspected");
      const tool = requests.at(-1)!.messages.find(m => m.role === "tool");
      assert.ok(JSON.stringify(tool)?.includes("visible-314159"), JSON.stringify(tool)?.slice(0, 320));
      assert.equal(readFileSync(join(dir, "test.txt"), "utf8"), "visible-314159");
      const profiles = join(repo.dir, ".opencode/agents");
      mkdirSync(profiles, { recursive: true });
      writeFileSync(join(profiles, "shell-observer.md"),
        '---\npermission:\n  bash:\n    "*": deny\n    "cat sample/*": allow\n---\nOnly display sample files.');
      const ask = () => askQuestion({ sessionId, ctx, repo, agent: "shell-observer", question: "Read the sample" });
      steps.push({ tool: "bash", args: { command: "cat sample/test.txt; echo chained" } }, "Refused");
      assert.equal((await ask()).text, "Refused");
      assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /single literal command/);
      steps.push({ tool: "bash", args: { command: "cat sample/test.txt" } }, "Read");
      assert.equal((await ask()).text, "Read");
      assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /visible-314159/);
      rmSync(join(profiles, "shell-observer.md"));
    } finally {
      delete process.env.HARNESS_COMMAND_IMAGE;
    }
  });
