import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

// buildPrefix reads knowledge from SQLite; point it at a throwaway DB.
process.env.SESSIONS_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), "prefix-test-")), "sessions.db");

const { buildPrefix } = await import("./context-prefix.js");
const { toConversationContext } = await import("./utils/slack-context.js");

const workspace = { methods: new Set<string>(), tools: [] };
const ctx = toConversationContext({
  userId: "U123",
  userName: "Ada Lovelace",
  userDisplayName: "ada",
  userTitle: "Staff Engineer",
  userStatusText: "heads down",
  channelId: "C456",
  channelName: "eng-questions",
  channelTopic: "Ask about the codebase",
  channelPurpose: "Engineering Q&A",
  channelType: "channel",
  threadTs: "1700000000.000100",
  customPrompt: "Answer tersely.",
  threadContext: "Bob: what does the ledger do?",
  linkedThreadContext: "Carol: see the migration plan",
});

describe("Slack prompts", () => {
  it("names only authorized memory methods and separates transcript data", () => {
    const text = buildPrefix({ ctx, mode: "qa", isNew: true, tools: [], methods: new Set(["knowledge_search_knowledge"]) });
    assert.match(text, /READ-ONLY Q&A/);
    assert.match(text, /knowledge_search_knowledge/);
    assert.doesNotMatch(text, /knowledge_save_memory|knowledge_recall_memories/);
    assert.match(text, /<\/instructions>[\s\S]*<thread_context>\nBob:/);
    assert.match(text, /<linked_thread_context>\nCarol:/);
  });

  it("keeps follow-ups short with the current tools and channel instructions", () => {
    const text = buildPrefix({ ...workspace, ctx, mode: "qa", isNew: false, tools: ["linear"] });
    assert.match(text, /linear tools available/);
    assert.match(text, /Answer tersely/);
    assert.doesNotMatch(text, /Bob:|READ-ONLY/);
  });

  it("keeps phase-specific permissions out of stored messages", () => {
    for (const isNew of [true, false]) {
      const plan = buildPrefix({ ...workspace, ctx, mode: "planning", isNew });
      assert.equal(plan, buildPrefix({ ...workspace, ctx, mode: "code", isNew }));
      assert.match(plan, /Only the bot can change the approval state/);
      assert.doesNotMatch(plan, /PLANNING mode|READ-ONLY Q&A/);
    }
  });
});

describe("buildPrefix (other surfaces)", () => {
  it("uses the surface's name, place and formatting rules", () => {
    const out = buildPrefix({
      ...workspace, isNew: true,
      mode: "qa",
      ctx: {
        surface: { name: "Linear", messageNoun: "Linear comments", formattingRules: ["Use Linear Markdown."] },
        requester: { id: "lin-u1", name: "Ada" },
        place: { label: "Issue", id: "ENG-12", name: "ENG-12 Fix login" },
        linkedConversation: "other issue",
      },
    });
    assert.match(out, /Your answers appear as Linear comments\./);
    assert.match(out, /2\. Use Linear Markdown\.\n3\. If you need clarification/);
    assert.match(out, /Issue: ENG-12 Fix login \(issue ID: ENG-12\)/);
    assert.match(out, /link to another Linear thread/);
    assert.doesNotMatch(out, /Slack/);
  });

  it("renders Linear's notes, issue URL and requester email", async () => {
    const { LINEAR_SURFACE } = await import("./surfaces/linear/agent.js");
    const out = buildPrefix({
      ...workspace, isNew: true,
      mode: "qa",
      ctx: {
        surface: LINEAR_SURFACE,
        requester: { id: "lin-u1", name: "Ada", email: "ada@example.com" },
        place: { label: "Issue", id: "ENG-12", name: "Fix login", url: "https://linear.app/x/issue/ENG-12" },
      },
    });
    assert.match(out, /User: Ada <ada@example\.com> \(user ID: lin-u1\)/);
    assert.match(out, /Issue: Fix login \(issue ID: ENG-12\)\nIssue URL: https:\/\/linear\.app/);
    assert.match(out, /Scheduling isn't available from Linear/);
  });
});
