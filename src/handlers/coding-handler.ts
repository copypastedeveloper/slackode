import { randomUUID } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import type { KnownBlock } from "@slack/types";
import {
  getChannelConfig,
  hasRole, updateCodingSessionAgent, offerCodingPlan, decideCodingPlan, offerCodingPR,
  SessionStatus,
} from "../sessions.js";
import { enrichContextForCoding } from "../agents/client.js";
import {
  getActiveCodingSession, createCodingSession, askCodingQuestion,
  listCodingAgents,
} from "../coding-session.js";
import { getSlackContext, fetchThreadContext, fetchLinkedThreads, toConversationContext, type SlackContext } from "../utils/slack-context.js";
import { downloadTurnFiles, type SlackFile } from "../utils/slack-files.js";
import { attachedFiles, rememberFiles } from "../db/session-files.js";
import { createProgressUpdater } from "../utils/progress.js";
import { safePostResponse } from "../surfaces/slack.js";
import { Action, BlockPrefix, CODING_CHOICES_PER_ROW } from "../constants.js";
import { getEnabledRepos, getUserGithubToken } from "../sessions.js";
import { resolveRepoForChannel } from "../repo-manager.js";
import { runtimeFor } from "../agents/runtime.js";
import { draftRecoveryEnabled } from "../agents/coding-drafts.js";
import { slackIdentity } from "../db/slack-threads.js";

// ── Coding session button builders ──

function codingPRButtons(threadTs: string, blockId: string): KnownBlock {
  return {
    type: "actions",
    block_id: blockId,
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "Status" },
        action_id: Action.CODING_STATUS,
        value: threadTs,
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Create PR" },
        action_id: Action.CODING_PR,
        value: threadTs,
        style: "primary",
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Done (PR & End)" },
        action_id: Action.CODING_DONE,
        value: threadTs,
        style: "primary",
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Cancel" },
        action_id: Action.CODING_CANCEL,
        value: threadTs,
        confirm: {
          title: { type: "plain_text", text: "Cancel coding session?" },
          text: { type: "plain_text", text: "Any uncommitted changes will be discarded." },
          confirm: { type: "plain_text", text: "Cancel session" },
          deny: { type: "plain_text", text: "Keep working" },
        },
        style: "danger",
      },
    ],
  } as KnownBlock;
}


function codingPlanButtons(threadTs: string, blockId: string): KnownBlock {
  return {
    type: "actions",
    block_id: blockId,
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "Approve Plan" },
        action_id: Action.CODING_APPROVE,
        value: threadTs,
        style: "primary",
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Revise Plan" },
        action_id: Action.CODING_REVISE,
        value: threadTs,
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Cancel" },
        action_id: Action.CODING_CANCEL,
        value: threadTs,
        confirm: {
          title: { type: "plain_text", text: "Cancel coding session?" },
          text: { type: "plain_text", text: "The session will be destroyed." },
          confirm: { type: "plain_text", text: "Cancel session" },
          deny: { type: "plain_text", text: "Keep planning" },
        },
        style: "danger",
      },
    ],
  } as KnownBlock;
}

/**
 * Remove coding PR/plan buttons from all prior bot messages in the thread.
 * Called before posting a new response with these buttons so only the latest has them.
 */
async function stripPriorCodingButtons(
  client: WebClient,
  channel: string,
  threadTs: string,
): Promise<void> {
  try {
    const replies = await client.conversations.replies({
      channel,
      ts: threadTs,
      limit: 200,
    });
    for (const msg of replies.messages ?? []) {
      if (!msg.bot_id || !msg.blocks || !msg.ts) continue;
      const blocks = msg.blocks as KnownBlock[];
      const isStrippable = (b: KnownBlock) =>
        b.type === "actions" && "block_id" in b &&
        typeof (b as { block_id?: string }).block_id === "string" &&
        ((b as { block_id: string }).block_id.startsWith(BlockPrefix.CODING_PR) ||
         (b as { block_id: string }).block_id.startsWith(BlockPrefix.CODING_PLAN));
      const hasActionBlock = blocks.some(isStrippable);
      if (!hasActionBlock) continue;
      const cleaned = blocks.filter((b) => !isStrippable(b));
      await client.chat.update({
        channel,
        ts: msg.ts,
        text: msg.text ?? "",
        blocks: cleaned,
      });
    }
  } catch (err) {
    console.warn("[slack] Failed to strip prior coding buttons:", err);
  }
}

// ── Coding message handler ──

export interface CodingMessageOpts {
  text: string;
  files: SlackFile[];
  channelId: string;
  userId: string;
  threadTs: string;
  eventTs: string;
  isThread: boolean;
  botUserId?: string;
  client: WebClient;
  slackCtx: SlackContext;
}

/**
 * Handle a message in an active coding thread.
 * Routes the user's message to the runtime that owns the session.
 */
export async function handleCodingMessage(opts: CodingMessageOpts): Promise<void> {
  const { text, files: eventFiles, channelId, threadTs, eventTs, isThread, botUserId, client, slackCtx } = opts;

  const session = getActiveCodingSession(threadTs);
  if (!session || session.channelId !== channelId) return;

  // If awaiting approval, don't route to agent — tell user to use buttons
  if (session.status === SessionStatus.AWAITING_APPROVAL) {
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: "_Please use the *Approve Plan* or *Revise Plan* buttons above to proceed. Click Revise if you'd like to give feedback._",
    });
    return;
  }

  // Strip buttons from prior messages while the bot is working
  await stripPriorCodingButtons(client, channelId, threadTs);

  const placeholder = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "_Working on it..._",
  });
  const placeholderTs = placeholder.ts!;

  try {
    // Fetch thread context if mid-thread — includes the prior Q&A conversation
    // so the coding agent knows what was discussed before "code" was invoked.
    let threadFiles: SlackFile[] = [];
    if (isThread) {
      const ctx = await fetchThreadContext(client, channelId, threadTs, eventTs, botUserId);
      if (ctx.text) {
        slackCtx.threadContext = ctx.text;
      }
      threadFiles = ctx.files;
    }

    const attached = session.opencodeSessionId && threadFiles.length
      ? attachedFiles("coding", threadTs, session.opencodeSessionId)
      : undefined;
    const { files, keys } = await downloadTurnFiles(client, eventFiles, threadFiles, attached);

    const question = text || "Continue with the task.";

    // Attach custom prompt
    const channelConfig = getChannelConfig(channelId);
    if (channelConfig) {
      slackCtx.customPrompt = channelConfig.customPrompt;
    }

    // Resolve linked threads
    try {
      const linked = await fetchLinkedThreads(client, question, slackCtx, botUserId);
      if (linked) slackCtx.linkedThreadContext = linked;
    } catch {
      // Non-fatal
    }

    const progress = createProgressUpdater(client, channelId, placeholderTs);

    const result = await askCodingQuestion({
      session,
      question,
      ctx: toConversationContext(slackCtx),
      onProgress: (status: string) => { progress.update(status); },
      files,
    });

    await progress.stop();

    if (result.failed || result.capped) {
      await client.chat.update({ channel: channelId, ts: placeholderTs, text: result.text });
      return;
    }

    if (session.opencodeSessionId && !result.failed && !result.capped && !result.deadSession) {
      rememberFiles("coding", threadTs, session.opencodeSessionId, keys);
    }

    // Check if the session was cancelled/destroyed while the agent was working.
    // If so, discard the response silently — the cancel handler already notified the user.
    const stillActive = getActiveCodingSession(threadTs);
    if (!stillActive || stillActive.opencodeSessionId !== session.opencodeSessionId ||
        stillActive.agent !== session.agent || stillActive.status !== session.status) {
      console.log(`[coding] Session ${threadTs} was destroyed while agent was working — discarding response.`);
      await client.chat.delete({ channel: channelId, ts: placeholderTs }).catch(() => {});
      return;
    }

    // Choose buttons based on session phase
    const isPlanning = stillActive.status === SessionStatus.PLANNING;
    const blockId = (isPlanning ? BlockPrefix.CODING_PLAN : BlockPrefix.CODING_PR) + randomUUID();
    const buttons = isPlanning ? codingPlanButtons(threadTs, blockId) : codingPRButtons(threadTs, blockId);
    // Register before the Slack call so a late acknowledgement cannot revive
    // this offer after the next turn has already invalidated it.
    if (!isPlanning && session.opencodeSessionId) {
      offerCodingPR(threadTs, channelId, session.opencodeSessionId, blockId);
    }

    await safePostResponse({
      client, channel: channelId, threadTs, placeholderTs,
      rawMarkdown: result.text,
      actionButtons: buttons,
    });

    // After posting the plan, transition to awaiting approval
    if (isPlanning && session.opencodeSessionId) {
      offerCodingPlan(threadTs, channelId, session.opencodeSessionId, session.agent, blockId);
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    // If the session was aborted (cancelled), silently clean up the placeholder
    if (err.message === "Session aborted") {
      console.log(`[coding] Session ${threadTs} aborted — cleaning up placeholder.`);
      await client.chat.delete({ channel: channelId, ts: placeholderTs }).catch(() => {});
      return;
    }
    console.error("[coding] Error:", err.message);
    if (err.stack) console.error(err.stack);
    await client.chat.update({
      channel: channelId,
      ts: placeholderTs,
      text: `_Error in coding session: ${err.message}_`,
    });
  }
}

// ── Agent selection ──

interface PendingCodingRequest {
  request: CodeStartOpts;
  createdAt: number;
  choices?: Map<string, string>;
  branch?: string;
}

const pendingCodingRequests = new Map<string, PendingCodingRequest>();
const PENDING_REQUEST_TTL_MS = 30 * 60 * 1000;

function purgeStalePendingRequests(): void {
  const now = Date.now();
  for (const [key, req] of pendingCodingRequests) {
    if (now - req.createdAt > PENDING_REQUEST_TTL_MS) pendingCodingRequests.delete(key);
  }
}

/** Keep names server-side. Each click resolves to one offered row and column
 * for the original request, even when multiple rows reuse the same action IDs. */
async function offerChoices(
  request: CodeStartOpts, text: string, names: string[], defaultName?: string,
  session?: { branch: string; placeholder: string },
) {
  const { threadTs, channelId: channel, client } = request;
  const choices = new Map<string, string>();
  const pending = { request, createdAt: Date.now(), choices, branch: session?.branch };
  pendingCodingRequests.set(threadTs, pending);
  const rows: KnownBlock[] = [];
  for (let start = 0; start < names.length; start += CODING_CHOICES_PER_ROW) {
    const block_id = (session ? BlockPrefix.AGENT_SELECT : BlockPrefix.REPO_SELECT) + randomUUID();
    const elements = names.slice(start, start + CODING_CHOICES_PER_ROW).map((name, i) => {
      const action_id = (session ? Action.SELECT_AGENT_PREFIX : Action.SELECT_REPO_PREFIX) + i;
      choices.set(block_id + action_id, name);
      const label = name === defaultName ? name + " (default)" : name;
      const button = label.length > 75 ? label.slice(0, 36) + "…" + label.slice(-36) : label;
      return { type: "button" as const, text: { type: "plain_text" as const, text: button }, action_id, value: threadTs };
    });
    rows.push({ type: "actions", block_id, elements });
  }
  // Reserve one of the 50 message blocks for the title.
  for (let i = 0; i < rows.length && pendingCodingRequests.get(threadTs) === pending; i += 49) {
    const blocks: KnownBlock[] = [{ type: "section", text: { type: "mrkdwn", text } }, ...rows.slice(i, i + 49)];
    if (!i && session) await client.chat.update({ channel, ts: session.placeholder, text, blocks });
    else await client.chat.postMessage({ channel, thread_ts: threadTs, text, blocks });
  }
}

function pendingFor(thread: string, channel: string, user: string) {
  purgeStalePendingRequests();
  const pending = pendingCodingRequests.get(thread);
  if (pending?.request.channelId === channel && pending.request.userId === user && hasRole(user, "developer")) return pending;
}

export async function resumeCodingSelection(
  thread: string, channel: string, user: string, block: string, action: string,
) {
  const pending = pendingFor(thread, channel, user);
  const name = pending?.choices?.get(block + action);
  if (!pending || !name || !getUserGithubToken(user)) return;
  const { request, branch } = pending;
  pendingCodingRequests.delete(thread);
  if (!branch) return createSessionAndProceed({ ...request, repoName: name });

  const session = getActiveCodingSession(thread);
  if (session?.branch !== branch || session.channelId !== channel || session.userId !== user ||
      session.status !== SessionStatus.PLANNING) return;
  updateCodingSessionAgent(thread, name);
  await request.client.chat.postMessage({ channel, thread_ts: thread, text: `Using agent: \`${name}\`` });
  await handleCodingMessage({ ...request, text: request.description });
}

export async function resumeCodingAfterPATConnect(thread: string, channel: string, user: string) {
  const pending = pendingFor(thread, channel, user);
  if (!pending || pending.choices) return;
  pendingCodingRequests.delete(thread);
  await handleCodeStart(pending.request);
}

// ── Plan approval / revision ──

/**
 * Handle plan approval — transition to coding phase and execute the plan.
 */
export async function handleApprove(
  threadTs: string,
  userId: string,
  client: WebClient,
  channelId: string,
  blockId: string,
): Promise<void> {
  const session = getActiveCodingSession(threadTs);
  if (!session || !decideCodingPlan(threadTs, channelId, blockId, "approve")) return;

  // Strip plan buttons
  await stripPriorCodingButtons(client, channelId, threadTs);

  const placeholder = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "_Plan approved! Executing changes..._",
  });

  try {
    const slackCtx = await getSlackContext(client, userId, channelId, channelId.startsWith("D") ? "dm" : "channel");
    const channelConfig = getChannelConfig(channelId);
    if (channelConfig) slackCtx.customPrompt = channelConfig.customPrompt;

    const progress = createProgressUpdater(client, channelId, placeholder.ts!);

    // The agent already has the plan in its conversation context —
    // just tell it to execute
    const result = await askCodingQuestion({
      session: { ...session, status: SessionStatus.ACTIVE },
      question: "The user has approved your plan. Now execute it — write all the code changes you described.",
      ctx: toConversationContext(slackCtx),
      onProgress: (status: string) => { progress.update(status); },
    });

    await progress.stop();

    // Check if the session was cancelled while the agent was executing
    const stillActive = getActiveCodingSession(threadTs);
    if (!stillActive || stillActive.opencodeSessionId !== session.opencodeSessionId) {
      console.log(`[coding] Session ${threadTs} was destroyed during execution — discarding response.`);
      await client.chat.delete({ channel: channelId, ts: placeholder.ts! }).catch(() => {});
      return;
    }

    const prBlock = BlockPrefix.CODING_PR + randomUUID();
    if (!result.failed && !result.capped && stillActive.opencodeSessionId) {
      offerCodingPR(threadTs, channelId, stillActive.opencodeSessionId, prBlock);
    }
    await safePostResponse({
      client, channel: channelId, threadTs, placeholderTs: placeholder.ts!,
      rawMarkdown: result.text,
      actionButtons: result.failed || result.capped ? undefined : codingPRButtons(threadTs, prBlock),
    });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (err.message === "Session aborted") {
      console.log(`[coding] Session ${threadTs} aborted during execution — cleaning up.`);
      await client.chat.delete({ channel: channelId, ts: placeholder.ts! }).catch(() => {});
      return;
    }
    console.error("[coding] Approve error:", err.message);
    await client.chat.update({
      channel: channelId,
      ts: placeholder.ts!,
      text: `_Error executing plan: ${err.message}_`,
    });
  }
}

/**
 * Handle plan revision request — keep in planning state and ask for feedback.
 */
export async function handleRevise(
  threadTs: string,
  _userId: string,
  client: WebClient,
  channelId: string,
  blockId: string,
): Promise<void> {
  if (!getActiveCodingSession(threadTs) || !decideCodingPlan(threadTs, channelId, blockId, "revise")) return;

  await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "What would you like to change about the plan? Type your feedback and I'll revise it.",
  });
}

// ── Code start (new coding session) ──

interface CodeStartOpts {
  description: string;
  agent?: string;
  channelId: string;
  userId: string;
  threadTs: string;
  client: WebClient;
  slackCtx: SlackContext;
  files: SlackFile[];
  eventTs: string;
  isThread: boolean;
  botUserId?: string;
}

/**
 * Start a new coding session in response to "code <description>".
 *
 * Flow:
 * 1. If multiple repos and no explicit agent → show repo selection buttons
 * 2. After repo is selected (or only one repo) → create session
 * 3. If repo agents exist → show agent selection buttons
 * 4. After agent is selected (or no repo agents) → proceed to coding
 */
export async function handleCodeStart(opts: CodeStartOpts): Promise<void> {
  const { agent, channelId, userId, threadTs, client } = opts;

  // ── PAT gate: require GitHub connection before starting a coding session ──
  purgeStalePendingRequests();
  const ghToken = getUserGithubToken(userId);
  if (!ghToken) {
    // Store pending request so we can resume after PAT connect
    pendingCodingRequests.set(threadTs, { request: opts, createdAt: Date.now() });

    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: "You need to connect your GitHub account before starting a coding session. " +
        "This ensures commits and PRs are attributed to you.",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "You need to connect your GitHub account before starting a coding session.\n" +
              "This ensures commits and PRs are attributed to you.",
          },
        },
        {
          type: "actions",
          block_id: `${BlockPrefix.GITHUB_CONNECT}${threadTs}`,
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Connect GitHub" },
              action_id: Action.GITHUB_CONNECT,
              value: JSON.stringify({ threadTs, channelId }),
              style: "primary",
            },
          ],
        },
      ],
    });
    return;
  }

  // Check if multiple repos exist and no agent was explicitly specified
  const allRepos = getEnabledRepos();
  if (!agent && allRepos.length > 1) {
    return offerChoices(opts, "*Select a repository for this coding session:*",
      allRepos.map(r => r.name), resolveRepoForChannel(channelId)?.name);
  }
  await createSessionAndProceed(opts);
}

async function createSessionAndProceed(opts: CodeStartOpts & { repoName?: string }): Promise<void> {
  const { description, agent, channelId, userId, threadTs, client, botUserId, repoName } = opts;

  const startMsg = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: "_Starting coding session... This may take 10-15 seconds while the environment initializes._",
  });
  const startMsgTs = startMsg.ts!;

  try {
    const installation = draftRecoveryEnabled() && runtimeFor(channelId) === "harness"
      ? await slackIdentity(client, undefined, botUserId) : undefined;
    // Enrich the description with external context (Linear tickets, etc.) in parallel
    // with session creation — enrichment uses the Q&A server, session creation starts coding server
    const [enrichedDescription, session] = await Promise.all([
      enrichContextForCoding(description, channelId, { userId, threadKey: threadTs }),
      createCodingSession(threadTs, userId, channelId, agent ?? "code", description, repoName, installation),
    ]);

    // If no agent was explicitly specified, check for repo-provided agents
    if (!agent) {
      const allAgents = await listCodingAgents(threadTs);
      const repoAgents = allAgents.filter((a) => !a.builtIn);
      console.log(`[coding] Repo agents: [${repoAgents.map((a) => a.name).join(", ")}]`);

      if (repoAgents.length > 0) {
        const text = `*Coding session ready!*\nRepo: \`${session.repoName}\`\nBranch: \`${session.branch}\`\n\nSelect an agent:`;
        await offerChoices({ ...opts, description: enrichedDescription }, text,
          ["code", ...repoAgents.map(a => a.name)], "code", { branch: session.branch, placeholder: startMsgTs });
        return;
      }
    }

    // No agent selection needed — clean up any pending request and proceed
    pendingCodingRequests.delete(threadTs);
    const agentLabel = session.agent !== "code" ? `\nAgent: \`${session.agent}\`` : "";

    const startText = `*Coding session started!*\nRepo: \`${session.repoName}\`\nBranch: \`${session.branch}\`${agentLabel}`;
    await client.chat.update({
      channel: channelId,
      ts: startMsgTs,
      text: startText,
    });

    await handleCodingMessage({ ...opts, text: enrichedDescription });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    console.error("[coding] Failed to start session:", err.message);
    await client.chat.update({
      channel: channelId,
      ts: startMsgTs,
      text: `_Failed to start coding session: ${err.message}_`,
    });
  }
}
