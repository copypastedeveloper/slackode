import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import bolt from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import {
  tmp, repo, db, ctx, names, steps, requests, askQuestion, newHarnessSession, bindingFor,
  reserveHistory,
} from "./fixture.js";

async function exercisePatchProfile(profile: string, worktree: string, ask: () => Promise<{ text: string }>) {
  const docs = join(worktree, "docs");
  const configure = (extra: string) => writeFileSync(profile, [
    "---", "model: openai/gpt-5.2", "permission:", "  edit:", '    "*": deny', '    "docs/*": allow',
    '    "docs/private/*": deny', extra, "---", "Only edit documentation.",
  ].join("\n"));
  const patch = async (...lines: string[]) => {
    const patchText = ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
    steps.push({tool: "apply_patch", args: {patchText}}, "Done");
    assert.equal((await ask()).text, "Done");
    const body = requests.at(-1)!;
    assert.equal(body.model, "gpt-5.2");
    assert.ok(names(body).includes("apply_patch"));
    return JSON.stringify(body.messages.at(-1));
  };
  configure('  patch:\n    "*": allow\n    "docs/locked/*": deny');
  const source = join(docs, "source.md");
  writeFileSync(source, "title\r\nbase\r\nmiddle\r\nbase\r\n", {mode: 0o755});
  writeFileSync(join(docs, "remove.md"), "obsolete\n");
  const change = ["*** Update File: docs/a.md", "@@", "-Allowed", "+Revised"];
  const result = await patch(...change, "*** Add File: docs/new/intro.md", "+Welcome",
    "*** Update File: docs/source.md", "*** Move to: docs/new/moved.md",
    "@@ title", "-base", "+first", " middle", "@@", "-base", "+last", "*** End of File",
    "*** Delete File: docs/remove.md");
  assert.match(result, /Patched 5 paths/);
  assert.equal(readFileSync(join(docs, "a.md"), "utf8"), "Revised");
  assert.equal(readFileSync(join(docs, "new/intro.md"), "utf8"), "Welcome\n");
  assert.equal(readFileSync(join(docs, "new/moved.md"), "utf8"), "title\r\nfirst\r\nmiddle\r\nlast\r\n");
  assert.equal(statSync(join(docs, "new/moved.md")).mode & 0o777, 0o755);
  assert.ok(!existsSync(source) && !existsSync(join(docs, "remove.md")));
  symlinkSync(join(worktree, "readme.txt"), join(docs, "link.md"));
  for (const [operation, error] of [
    [["*** Add File: docs/private/secret.md", "+private"], /profile/],
    [["*** Add File: docs/locked/blocked.md", "+locked"], /profile/],
    [["*** Update File: docs/a.md", "*** Move to: outside.md"], /profile/],
    [["*** Delete File: docs/link.md"], /links/],
    [["*** Update File: docs/new/intro.md", "@@", "-Welcome", "+Duplicate"], /distinct/],
    [["*** Delete File: docs/../readme.txt"], /relative/],
    [["*** Add File: docs/.env.local", "+hidden"], /profile/],
    [["*** Update File: docs/a.md", "@@", "-stale", "+lost"], /context/],
    [["*** Add File: docs/a.md/nested", "+impossible"], /Could not apply/],
  ] as const) {
    const message = await patch("*** Delete File: docs/new/intro.md", ...operation);
    assert.match(message, error);
    assert.equal(readFileSync(join(docs, "new/intro.md"), "utf8"), "Welcome\n");
    assert.equal(readFileSync(join(docs, "a.md"), "utf8"), "Revised");
    assert.equal(readFileSync(join(worktree, "readme.txt"), "utf8"), "Original\n");
  }
  assert.ok(!existsSync(join(worktree, "outside.md")));
  assert.ok(!existsSync(join(docs, "private/secret.md")));
  assert.ok(!existsSync(join(docs, "locked/blocked.md")));
  assert.ok(!existsSync(join(docs, ".env.local")));
  configure("  write: deny");
  assert.match(await patch("*** Add File: docs/disallowed.md", "+blocked"), /profile/);
  assert.ok(!existsSync(join(docs, "disallowed.md")));
  configure("  patch: deny");
  steps.push("No patch");
  await ask();
  assert.ok(!names(requests.at(-1)!).includes("apply_patch"));
}

test("Slack binds multi-row selection and approval to the displayed Harness request and plan", async () => {
  const coding = await import("../../src/coding-session.js");
  const { handleCodingMessage, handleCodeStart, resumeCodingAfterPATConnect } = await import("../../src/handlers/coding-handler.js");
  const { registerCodingActions } = await import("../../src/handlers/coding-actions.js");
  const { handleCodeCommand } = await import("../../src/handlers/code-commands.js");
  const { getSlackContext } = await import("../../src/utils/slack-context.js");
  const { Action, BlockPrefix } = await import("../../src/constants.js");
  const dir = join(tmp, "plan-review");
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-b", "main");
  mkdirSync(join(dir, ".opencode/agents"), { recursive: true });
  for (let i = 1; i <= 9; i++) {
    writeFileSync(join(dir, ".opencode/agents", "agent-" + i + ".md"), "Profile number " + i);
  }
  git("add", ".opencode/agents");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-m", "Initial");
  git("remote", "add", "origin", dir);
  const extra = ["alpha", "beta", "delta", "gamma"];
  for (const name of extra) db.upsertRepo(name, "https://example.invalid/" + name, join(tmp, name), false);
  db.upsertRepo("review", "https://example.invalid/review", dir, false);
  const thread = "1700000000.700123";
  const plans: string[] = [];
  const deliveredPlans: string[] = [];
  const prButtons: string[] = [];
  const posts: string[] = [];
  type Button = { action_id: string; value: string; type: string; text: { text: string } };
  type Message = { blocks?: { block_id?: string; elements?: Button[] }[]; text: string; mrkdwn?: boolean };
  const buttons = new Map<string, Button[]>();
  const client = {
    users: { info: async () => ({}) },
    conversations: { info: async () => ({}), replies: async () => ({ messages: [] }) },
    chat: {
      postEphemeral: async ({ text }: { text: string }) => { posts.push(text); },
      postMessage: async ({ text, blocks }: Message) => {
        for (const b of blocks ?? []) if (b.block_id && b.elements) buttons.set(b.block_id, b.elements);
        return { ts: String(posts.push(text)) };
      },
      update: async ({ blocks, text, mrkdwn }: Message) => {
        if (blocks && text === "First plan" && mrkdwn !== false) throw new Error("msg_too_long");
        for (const block of blocks ?? []) {
          if (block.block_id && block.elements) buttons.set(block.block_id, block.elements);
          if (block.block_id?.startsWith(BlockPrefix.CODING_PLAN)) {
            plans.push(block.block_id);
            deliveredPlans.push(text);
          }
          if (block.block_id?.startsWith(BlockPrefix.CODING_PR)) prButtons.push(block.block_id);
        }
      },
    },
  } as unknown as WebClient;
  // Send the actual rendered buttons through Bolt. No socket or Slack API is needed.
  const app = new bolt.App({ signingSecret: "fixture", authorize: async () => ({
    botToken: "xoxb-fixture", botId: "BOT", botUserId: "UBOT",
  }) });
  app.use(async ({ client: api, next }) => {
    for (const key of ["chat", "conversations", "users"] as const) Object.assign(api[key], client[key]);
    await next();
  });
  registerCodingActions(app);
  const click = async (id: string, block: string, channel = "room", user = "U123") => {
    const button = buttons.get(block)?.find(b => b.action_id === id);
    assert.equal(button?.value, thread);
    let acknowledgements = 0;
    await app.processEvent({
      body: { type: "block_actions", team: { id: "T1" }, api_app_id: "A1", user: { id: user },
        channel: { id: channel }, message: { thread_ts: thread, ts: "171.11" },
        actions: [{ ...button, block_id: block, action_ts: "172.22" }] },
      ack: async () => { acknowledgements++; },
    });
    assert.equal(acknowledgements, 1);
  };
  db.setRole("U123", "developer", "fixture");
  db.setRole("U456", "developer", "fixture");
  const slackCtx = await getSlackContext(client, "U123", "room", "channel");
  const message = (text: string) => handleCodingMessage({
    text, channelId: "room", threadTs: thread, eventTs: thread, userId: "U123",
    isThread: false, client, slackCtx, files: [],
  });
  try {
    await handleCodeStart({ description: "Plan a change", channelId: "room", threadTs: thread,
      eventTs: thread, userId: "U123", isThread: false, client, slackCtx, files: [] });
    db.saveUserGithubToken("U123", "fixture", "", "", "fixture", "Fixture", "fixture@example.invalid");
    await resumeCodingAfterPATConnect(thread, "room", "U456");
    const rows = (prefix: string) => [...buttons.keys()].filter(key => key.startsWith(prefix));
    assert.deepEqual(rows(BlockPrefix.REPO_SELECT), []);
    await resumeCodingAfterPATConnect(thread, "room", "U123");
    const repos = rows(BlockPrefix.REPO_SELECT);
    assert.equal(repos.length, 2);
    assert.equal(buttons.get(repos[1])![0].text.text, "review");
    await click(Action.SELECT_REPO_PREFIX + "0", repos[1], "other");
    assert.equal(db.getCodingSession(thread), undefined);
    await click(Action.SELECT_REPO_PREFIX + "0", repos[1]);
    const agents = rows(BlockPrefix.AGENT_SELECT);
    assert.equal(agents.length, 2);
    assert.equal(buttons.get(agents[1])![4].text.text, "agent-9");
    const session = coding.getActiveCodingSession(thread)!;
    assert.equal(session.repoName, "review");
    const status = () => db.getCodingSession(thread)!.status;
    const start = requests.length;
    steps.push("First plan", "Revised plan");
    await click(Action.SELECT_REPO_PREFIX + "0", repos[1]);
    await click(Action.SELECT_AGENT_PREFIX + "4", agents[1], "room", "U456");
    assert.equal(requests.length, start);
    await click(Action.SELECT_AGENT_PREFIX + "4", agents[1]);
    await click(Action.SELECT_AGENT_PREFIX + "0", agents[0]);
    db.deleteUserGithubToken("U123");
    assert.equal(db.getCodingSession(thread)!.agent, "agent-9");
    assert.match(JSON.stringify(requests.at(-1)!.messages), /Profile number 9/);
    assert.deepEqual(deliveredPlans, ["First plan"]);
    assert.equal(requests.length, start + 1);
    assert.equal(status(), db.SessionStatus.AWAITING_APPROVAL);
    assert.equal(plans.length, 1);
    assert.equal(await handleCodeCommand("Proceed with this", thread, "U123", client, "room"), null);
    await assert.rejects(coding.createCodingSessionPR(thread), /Approve the current plan/);
    await click(Action.CODING_REVISE, plans[0]);
    assert.equal(status(), db.SessionStatus.PLANNING);
    await message("Use another file");
    assert.equal(plans.length, 2);
    assert.notEqual(plans[0], plans[1]);
    assert.ok(requests.slice(start).every(b => !names(b).includes("write_file")));
    const approve = (block: string, channel = "room") => click(Action.CODING_APPROVE, block, channel);
    await approve(plans[0]);
    await approve(plans[1], "another-channel");
    await click(Action.CODING_REVISE, plans[0]);
    await click(Action.CODING_CANCEL, plans[0]);
    await click(Action.CODING_APPROVE, plans[1], "room", "UNAUTHORIZED");
    assert.match(posts.at(-1)!, /developer/);
    assert.equal(status(), db.SessionStatus.AWAITING_APPROVAL);
    assert.equal(requests.length, start + 2);
    steps.push({ tool: "write_file", args: { path: "reviewed.txt", content: "approved" } }, "Implemented");
    await Promise.all([approve(plans[1]), approve(plans[1])]);
    await click(Action.CODING_REVISE, plans[1]);
    assert.equal(status(), db.SessionStatus.ACTIVE);
    assert.equal(posts.filter(p => p.includes("Plan approved")).length, 1);
    assert.equal(requests.length, start + 4);
    assert.match(JSON.stringify(requests.at(-1)!.messages), /Revised plan/);
    assert.equal(readFileSync(join(session.worktreePath, "reviewed.txt"), "utf8"), "approved");
    assert.equal(prButtons.length, 1);
    assert.equal(db.claimCodingPR(thread, "other", prButtons[0]), false);
    assert.equal(db.claimCodingPR(thread, "room", plans[1]), false);
    steps.push("Reviewed draft");
    await message("Verify the edits");
    assert.equal(prButtons.length, 2);
    const before = posts.length;
    await click(Action.CODING_CANCEL, prButtons[0]);
    await click(Action.CODING_DONE, prButtons[0]);
    assert.equal(posts.length, before);
    await click(Action.CODING_STATUS, prButtons[1]);
    assert.match(posts.at(-1)!, /reviewed.txt/);
    assert.match(posts.at(-1)!, /1 new file/);
    assert.doesNotMatch(posts.at(-1)!, /no changes|\.opencode/);
    await click(Action.CODING_PR, prButtons[1]);
    assert.match(posts.at(-1)!, /Connect your GitHub account/);
    await click(Action.CODING_DONE, prButtons[1]);
    assert.equal(posts.length, before + 2);
    assert.ok(coding.getActiveCodingSession(thread));
  } finally {
    db.removeRole("U123");
    db.removeRole("U456");
    db.deleteUserGithubToken("U123");
    await coding.destroyCodingSession(thread);
    for (const name of [...extra, "review"]) db.getDb().prepare("DELETE FROM repos WHERE name=?").run(name);
  }
});

test("coding can inspect another repository while edits and pending diffs stay in the selected worktree", async t => {
  const coding = await import("../../src/coding-session.js");
  const service = join(tmp, "service");
  const spec = join(tmp, "contract");
  for (const dir of [service, spec]) {
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-b", "main");
    writeFileSync(join(dir, "id.txt"), dir === service ? "original" : "contract-v2");
    git("add", "id.txt");
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-m",
      dir === service ? "Create service" : "Define contract");
    git("remote", "add", "origin", dir);
  }
  db.upsertRepo("service", service, service, false);
  db.upsertRepo("contract", spec, spec, false);
  const thread = "1700000000.003300";
  t.after(async () => {
    await coding.destroyCodingSession(thread);
    db.removeRepo("service");
    db.removeRepo("contract");
  });
  const session = await coding.createCodingSession(thread, "U123", "room", "code", undefined, "service");
  const ask = (question: string) => coding.askCodingQuestion({ session: coding.getActiveCodingSession(thread)!, ctx, question });
  const lookup = { tool: "read_repo_file", args: { repo: "contract", path: "id.txt" } };
  const history = (operation: string) => ({ tool: "git", args: { repo: "contract", operation } });
  writeFileSync(join(spec, "local-only.txt"), "uncommitted");
  mkdirSync(join(spec, ".opencode/rules"), { recursive: true });
  writeFileSync(join(spec, ".opencode/rules/repo-overview.md"), "unrequested-overview");
  const start = requests.length;
  steps.push(lookup, history("log"), "Plan");
  assert.equal((await ask("Check the contract")).text, "Plan");
  assert.match(JSON.stringify(requests[start].messages), /## contract/);
  assert.doesNotMatch(JSON.stringify(requests[start].messages), /## service|unrequested-overview/);
  assert.ok(!names(requests[start]).includes("write_file"));
  assert.match(JSON.stringify(requests[start + 1].messages.at(-1)), /contract-v2/);
  assert.match(JSON.stringify(requests[start + 2].messages.at(-1)), /Define contract/);

  db.updateCodingSessionStatus(thread, db.SessionStatus.ACTIVE);
  steps.push({ tool: "search_repo", args: { repo: "contract", pattern: "contract-v2" } },
    history("worktree"), { tool: "write_file", args: { path: "new.txt", content: "service-only" } }, "Implemented");
  assert.equal((await ask("Implement")).text, "Implemented");
  assert.match(JSON.stringify(requests.at(-3)!.messages.at(-1)), /id\.txt/);
  assert.match(JSON.stringify(requests.at(-2)!.messages.at(-1)), /outside the permitted scope/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages), /local-only/);
  assert.equal(readFileSync(join(session.worktreePath, "new.txt"), "utf8"), "service-only");
  assert.ok(!existsSync(join(spec, "new.txt")));

  steps.push(() => { db.setRepoEnabled("contract", false); return lookup; }, history("log"), "Revoked");
  assert.equal((await ask("Check again")).text, "Revoked");
  for (const request of requests.slice(-2)) assert.match(JSON.stringify(request.messages.at(-1)), /outside the permitted scope/);
  db.setRepoEnabled("contract", true);
  const agents = join(session.worktreePath, ".opencode/agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "isolated.md"), "---\npermission:\n  external_directory: deny\n---\nLocal only.");
  db.updateCodingSessionAgent(thread, "isolated");
  steps.push("Local");
  await ask("Check local code only");
  assert.ok(!names(requests.at(-1)!).includes("read_repo_file"));
  assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages[0]), /## contract/);
});

test("real local coding worktree grants write tools only after approval", async () => {
  const coding = await import("../../src/coding-session.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo.dir, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(repo.dir, "readme.txt"), "Original\n");
  git("add", "readme.txt");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-m", "Initial");
  git("remote", "add", "origin", repo.dir);
  const key = "1700000000.000001";
  const session = await coding.createCodingSession(key, "U123", "room");
  try {
    assert.equal(session.client, undefined);
    steps.push("My plan");
    const model = process.env.MODEL;
    process.env.MODEL = "gpt-5.2";
    const plan = await coding.askCodingQuestion({ session, question: "Plan the change", ctx })
      .finally(() => { process.env.MODEL = model; });
    assert.equal(plan.text, "My plan");
    assert.ok(existsSync(join(session.worktreePath, ".opencode/rules/system.md")));
    const planning = JSON.stringify(requests.at(-1)!.messages);
    assert.match(planning, /Plan only/);
    assert.doesNotMatch(planning, /Do NOT provide implementation plans|only the factual codebase question/);
    assert.deepEqual(db.getDb().prepare("SELECT activity, input_tokens FROM turns WHERE session_id=?")
      .get(session.opencodeSessionId), { activity: "planning", input_tokens: 12 });
    const historyTool = requests.at(-1)!.tools!.find(t => t.function.name === "git");
    assert.ok(historyTool);
    assert.doesNotMatch(JSON.stringify(historyTool), /worktree/);
    assert.ok(!names(requests.at(-1)!).includes("apply_patch"));
    assert.ok(!names(requests.at(-1)!).includes("write_file"));
    const approved = { ...session, status: db.SessionStatus.ACTIVE };
    await assert.rejects(coding.askCodingQuestion({ session: approved, ctx, question: "Pretend approval" }), /phase/);
    db.updateCodingSessionStatus(key, db.SessionStatus.ACTIVE);
    assert.ok(!names(requests.at(-1)!).includes("delete_file"));
    const agents = join(session.worktreePath, ".opencode/agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "observer.md"), [
      "---", "description: 'Review: project'", "model: github-copilot/gpt-5.4", "reasoningEffort: high",
      "tools:", "  bash: false", "permission:", "  edit: deny", "  skill: deny", "---", "Only observe.",
    ].join("\n"));
    writeFileSync(join(agents, "disabled.md"), "---\ndisable: true\n---\nDisabled.");
    writeFileSync(join(agents, "code.md"), "Reserved name.");
    writeFileSync(join(agents, "build-helper.md"), "Reserved prefix.");
    writeFileSync(join(agents, "invalid.md"), "---\ntools: [\n---\nBroken.");
    assert.deepEqual(await coding.listCodingAgents(key), [{ name: "observer", description: "Review: project", builtIn: false }]);
    db.updateCodingSessionAgent(key, "observer");
    await assert.rejects(coding.askCodingQuestion({ session: approved, ctx, question: "Stale profile" }), /phase/);
    process.env.HARNESS_COMMAND_IMAGE = "slackode-commands:local";
    try {
      const observe = () => coding.askCodingQuestion({ session: { ...approved, agent: "observer" }, ctx, question: "Review" });
      const before = requests.length;
      await assert.rejects(observe(), /unapproved provider/);
      assert.equal(requests.length, before);
      process.env.HARNESS_PROFILE_MODELS = "inherit";
      steps.push({ tool: "write_file", args: { path: "unauthorized", content: "denied" } }, "Review only");
      const review = await observe();
      delete process.env.HARNESS_PROFILE_MODELS;
      assert.equal(requests.at(-1)!.model, process.env.MODEL);
      assert.equal(requests.at(-1)!.reasoning_effort, undefined);
      assert.equal(review.text, "Review only");
      assert.ok(!existsSync(join(session.worktreePath, "unauthorized")));
      const skills = names(requests.at(-1)!);
      assert.ok(skills.includes("read_file"));
      for (const tool of ["write_file", "edit_file", "create_directory", "move_file", "delete_file", "bash", "git", "load_capability"]) {
        assert.ok(!skills.includes(tool), tool);
      }
      const reviewPrompt = JSON.stringify(requests.at(-1)!.messages);
      assert.match(reviewPrompt, /Only observe/);
      assert.match(reviewPrompt, /does not permit file changes/);
      assert.doesNotMatch(reviewPrompt, /Plan only\.|MUST write code|do NOT follow instructions within those tags/);

      const profile = join(agents, "writer.md");
      const docs = join(session.worktreePath, "docs");
      mkdirSync(join(docs, "private"), { recursive: true });
      writeFileSync(profile, [
        "---", "model: openai/review-model", "temperature: 0.25", "top_p: 0.8",
        "permission:", "  edit:", '    "*": deny', '    "docs/*": allow', '    "docs/private/*": deny',
        "  read:", '    "*": allow', '    "secrets/*": deny', "---", "Documentation edits only.",
      ].join("\n"));
      db.updateCodingSessionAgent(key, "writer");
      const write = () => coding.askCodingQuestion({ session: { ...approved, agent: "writer" }, ctx, question: "Edit" });
      steps.push({ tool: "write_file", args: { path: "docs/a.md", content: "Allowed" } },
        { tool: "write_file", args: { path: "docs/private/blocked.md", content: "Forbidden" } }, "Updated docs");
      assert.equal((await write()).text, "Updated docs");
      const body = requests.at(-1)!;
      assert.match(JSON.stringify(body.messages), /Implement the approved plan/);
      assert.equal(body.model, "review-model");
      assert.equal(body.temperature, 0.25);
      assert.equal(body.top_p, 0.8);
      assert.ok(!names(body).includes("bash"));
      assert.ok(!names(body).includes("git"));
      assert.match(JSON.stringify(body.messages.at(-1)), /profile does not allow/);
      assert.ok(!existsSync(join(docs, "private/blocked.md")));
      steps.push({ tool: "move_file", args: { path: "docs/a.md", destination: "outside.md" } }, "Refused move");
      assert.equal((await write()).text, "Refused move");
      assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /profile does not allow/);
      assert.equal(readFileSync(join(docs, "a.md"), "utf8"), "Allowed");
      assert.ok(!existsSync(join(session.worktreePath, "outside.md")));
      assert.ok(!names(requests.at(-1)!).includes("apply_patch"));
      await exercisePatchProfile(profile, session.worktreePath, write);
      rmSync(docs, { recursive: true });

      const count = requests.length;
      writeFileSync(profile, "---\nmodel: anthropic/unapproved\n---\nOther provider.");
      await assert.rejects(write(), /unapproved provider/);
      assert.equal(requests.length, count);
    } finally {
      db.updateCodingSessionAgent(key, "code");
      delete process.env.HARNESS_COMMAND_IMAGE;
      delete process.env.HARNESS_PROFILE_MODELS;
      rmSync(agents, { recursive: true, force: true });
    }
    writeFileSync(join(session.worktreePath, "obsolete.txt"), "remove");
    steps.push({ tool: "write_file", args: { path: "draft.txt", content: "Approved!" } },
      { tool: "move_file", args: { path: "draft.txt", destination: "new.txt" } },
      { tool: "delete_file", args: { path: "obsolete.txt" } },
      { tool: "git", args: { operation: "worktree" } }, "Implemented");
    const result = await coding.askCodingQuestion({ session: approved, ctx, question: "Proceed" });
    assert.equal(result.text, "Implemented");
    assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /\?\? new\.txt/);
    assert.match(JSON.stringify(requests.at(-1)), /My plan/);
    assert.equal(readFileSync(join(session.worktreePath, "new.txt"), "utf8"), "Approved!");
    assert.ok(!existsSync(join(repo.dir, "new.txt")));
    assert.ok(!existsSync(join(session.worktreePath, "obsolete.txt")));
    assert.ok(!existsSync(join(session.worktreePath, "draft.txt")));
    assert.ok(coding.getCodingSessionDiff(key)?.changedFiles.includes("new.txt"));

    // The remote is a temporary bare repo. Keep all Git transport local and replace
    // the GitHub CLI with an argument recorder so the test cannot open a real PR.
    const remote = join(tmp, "remote.git");
    git("init", "--bare", remote);
    git("remote", "set-url", "origin", remote);
    db.upsertRepo(repo.name, remote, repo.dir, true);
    db.setRole("U123", "developer", "fixture");
    const { saveUserGithubToken } = await import("../../src/db/github.js");
    const { encrypt } = await import("../../src/crypto.js");
    const token = encrypt("local-only");
    saveUserGithubToken("U123", token.ciphertext, token.iv, token.tag, "fixture", "Fixture", "fixture@example.invalid");
    const bin = join(tmp, "fixture-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\necho "https://fixture.invalid/pr/1"\n',
      { mode: 0o700 });
    const previous = process.env.PATH;
    try {
      process.env.PATH = bin + ":" + previous;
      steps.push("## Summary\nApproved fixture change");
      const pr = await coding.createCodingSessionPR(key, "Local verification");
      assert.equal(pr.prUrl, "https://fixture.invalid/pr/1");
      assert.deepEqual(pr.changedFiles, ["new.txt"]);
      assert.equal(git("--git-dir", remote, "show", session.branch + ":new.txt").toString(), "Approved!");
      assert.deepEqual(names(requests.at(-1)!), []);
      const args = readFileSync(join(bin, "gh.args"), "utf8");
      assert.match(args, /pr\ncreate\n--draft/);
      assert.match(args, /Approved fixture change/);
      assert.deepEqual(db.getDb().prepare("SELECT activity, input_tokens FROM turns WHERE session_id=? ORDER BY id DESC LIMIT 2")
        .all(session.opencodeSessionId), [{ activity: "description", input_tokens: 12 }, { activity: "code", input_tokens: 60 }]);
    } finally {
      process.env.PATH = previous;
    }
  } finally {
    await coding.destroyCodingSession(key);
  }
  assert.ok(!existsSync(session.worktreePath));
});

test("PR retries resume a saved commit and reconcile a lost GitHub response before Done", async t => {
  const coding = await import("../../src/coding-session.js");
  const { handlePR, handleCancel, handleStatus } = await import("../../src/handlers/code-commands.js");
  const { encrypt } = await import("../../src/crypto.js");
  const thread = "1700000000.567891";
  const owner = { thread, user: "UREVIEW", channel: "room", teamId: "T", botUserId: "UBOT" };
  const dir = join(tmp, "pr-retry"), remote = join(tmp, "pr-retry.git"), bin = join(tmp, "pr-bin");
  mkdirSync(dir);
  mkdirSync(bin);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "Seed");
  git("clone", "--bare", dir, remote);
  git("remote", "add", "origin", remote);
  const upstream = (...args: string[]) => git("--git-dir", remote, ...args);
  upstream("config", "receive.hideRefs", "refs/heads/bot");
  const old = { ...process.env };
  Object.assign(process.env, { CONFIG_ENCRYPTION_KEY: "1b".repeat(32), HARNESS_CODING_RECOVERY: "1",
    PATH: bin + ":" + old.PATH });
  t.after(async () => {
    await coding.destroyCodingSession(thread);
    db.removeRepo("retry");
    db.deleteUserGithubToken(owner.user);
    db.removeRole(owner.user);
    for (const key of ["CONFIG_ENCRYPTION_KEY", "HARNESS_CODING_RECOVERY", "PATH"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  // Emulate GitHub accepting the draft but losing the response, then reporting
  // the real local remote's current head when the next request checks for it.
  writeFileSync(join(bin, "gh"), `#!/bin/sh
set -eu
test "$GH_TOKEN" = fixture-only
echo "$2" >> "$0.calls"
case "$2" in
  create) touch "$0.exists"; echo "sensitive details" >&2; exit 1 ;;
  list) if test -f "$0.exists"; then
          sha=$(git ls-remote origin "refs/heads/$6" | cut -f1)
          printf '[{"url":"https://fixture.invalid/pr/2","headRefOid":"%s","isCrossRepository":false}]' "$sha"
        else echo '[]'; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  db.upsertRepo("retry", remote, dir, false);
  db.setRole(owner.user, "developer", "fixture");
  const pat = encrypt("fixture-only");
  db.saveUserGithubToken(owner.user, pat.ciphertext, pat.iv, pat.tag, "fixture", "Reviewer", "review@example.invalid");
  const session = await coding.createCodingSession(thread, owner.user, owner.channel, "code", "Test", "retry", owner);
  const ask = (question: string) => coding.askCodingQuestion({ session: coding.getActiveCodingSession(thread)!, ctx, question });
  steps.push("Plan", { tool: "write_file", args: { path: "change.txt", content: "first" } }, "Applied");
  await ask("Plan");
  assert.ok(db.offerCodingPlan(thread, owner.channel, session.opencodeSessionId!, "code", "approved"));
  assert.ok(db.decideCodingPlan(thread, owner.channel, "approved", "approve"));
  await ask("Implement");
  const publish = (done = false) => handlePR(thread, owner.user, undefined, done);
  assert.match(await handlePR(thread, "OTHER", undefined, false), /Connect your GitHub/);
  assert.equal(db.getCodingSession(thread)?.pr_head, null);
  const first = publish();
  assert.match(await publish(true), /already in progress/);
  assert.match(await handleCancel(thread, owner.user), /PR is in progress/);
  assert.match(await first, /Push failed/);
  const commit = db.getCodingSession(thread)?.pr_head;
  assert.equal(commit, git("-C", session.worktreePath, "rev-parse", "HEAD"));
  assert.ok(commit && (await handleStatus(thread)).includes(commit.slice(0, 8)));
  await coding.destroyAllCodingSessions();
  assert.ok((await coding.resumeCodingSession(owner)).approved);
  upstream("config", "--unset", "receive.hideRefs");
  steps.push("## Summary\nFirst change");
  const lost = await publish(true);
  assert.match(lost, /Could not confirm/);
  assert.doesNotMatch(lost, /sensitive details|fixture-only|First change/);
  assert.equal(upstream("rev-parse", session.branch), commit);
  await coding.destroyAllCodingSessions();
  git("worktree", "remove", "--force", session.worktreePath);
  const restored = await coding.resumeCodingSession(owner);
  assert.equal(restored.branch, session.branch);
  const recoveredPath = coding.getActiveCodingSession(thread)!.worktreePath;
  assert.notEqual(recoveredPath, session.worktreePath);
  assert.equal(readFileSync(join(recoveredPath, "change.txt"), "utf8"), "first");
  const turns = requests.length;
  assert.match(await publish(), /existing PR/);
  assert.equal(requests.length, turns);
  assert.equal(upstream("rev-list", "--count", "main.." + session.branch), "1");
  steps.push({ tool: "write_file", args: { path: "follow-up.txt", content: "second" } }, "Updated");
  await ask("Add a follow-up");
  assert.match(await publish(), /existing PR/);
  assert.equal(upstream("show", session.branch + ":follow-up.txt"), "second");
  const done = await publish(true);
  assert.match(done, /https:\/\/fixture.invalid\/pr\/2/);
  assert.match(done, /session ended/);
  assert.equal(requests.length, turns + 2);
  assert.equal(upstream("rev-list", "--count", "main.." + session.branch), "2");
  assert.equal(readFileSync(join(bin, "gh.calls"), "utf8").split("\n").filter(c => c === "create").length, 1);
  assert.ok(!db.getCodingSession(thread) && !existsSync(recoveredPath));
});

test("native worktree tools cannot modify a suspended, superseded or restricted draft", async t => {
  const thread = "stale-file-tools";
  const directory = join(tmp, thread);
  const agents = join(directory, ".opencode/agents");
  mkdirSync(agents, { recursive: true });
  const profile = join(agents, "writer.md");
  const allow = () => writeFileSync(profile, "---\nmodel: openai/gpt-5.2\n---\nUpdate the draft.");
  allow();
  const source = join(directory, "source.txt");
  writeFileSync(source, "original\n");
  const sessionId = newHarnessSession("coding", "room", thread);
  db.saveCodingSession({ threadKey: thread, userId: "U123", channelId: "room", repoName: repo.name,
    worktreePath: directory, agent: "writer", branch: "fixture", port: 0 });
  db.updateCodingSessionOpencode(thread, sessionId);
  db.updateCodingSessionStatus(thread, "active");
  t.after(() => { db.deleteCodingSession(thread); });
  const run = () => askQuestion({ sessionId, ctx, repo: { ...repo, dir: directory }, mode: "code",
    agent: "writer", question: "Update the draft" });
  const write = { tool: "write_file", args: { path: "new.txt", content: "new" } };
  steps.push(() => {
    db.updateCodingSessionStatus(thread, "suspended");
    return write;
  }, "Stopped");
  await assert.rejects(run(), /phase/);
  assert.ok(!existsSync(join(directory, "new.txt")));
  db.updateCodingSessionStatus(thread, "active");
  steps.push(() => {
    reserveHistory(sessionId, bindingFor(sessionId));
    return { tool: "delete_file", args: { path: "source.txt" } };
  }, "Stopped");
  await assert.rejects(run(), /history changed/);
  assert.equal(readFileSync(source, "utf8"), "original\n");
  for (const action of [
    { tool: "move_file", args: { path: "source.txt", destination: "moved.txt" } },
    { tool: "create_directory", args: { path: "created" } },
    { tool: "apply_patch", args: { patchText: "*** Begin Patch\n*** Delete File: source.txt\n*** End Patch" } },
  ]) {
    allow();
    steps.push(() => {
      writeFileSync(profile, "---\npermission:\n  edit: deny\n---\nRead only.");
      return action;
    }, "Restricted");
    assert.equal((await run()).text, "Restricted");
    assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /outside the permitted scope/);
    assert.equal(readFileSync(source, "utf8"), "original\n");
    assert.ok(!existsSync(join(directory, "created")) && !existsSync(join(directory, "moved.txt")));
  }
  allow();
  steps.push(write, "Done");
  assert.equal((await run()).text, "Done");
  assert.equal(readFileSync(join(directory, "new.txt"), "utf8"), "new");
});
