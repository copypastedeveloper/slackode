import type { WebClient } from "@slack/web-api";
import { getCodingSession, hasRole, SessionStatus } from "../sessions.js";
import { getActiveCodingSession, resumeCodingSession } from "../coding-session.js";
import { CodingCommandPending } from "../agents/coding-sandbox.js";
import { getSlackContext, fetchThreadContext, fetchLinkedThreads, toConversationContext, type SlackContext } from "../utils/slack-context.js";
import { downloadFiles, downloadTurnFiles, TEXT_MIMES, type SlackFile } from "../utils/slack-files.js";
import { attachedFiles, rememberFiles } from "../db/session-files.js";
import { SlackSurface } from "../surfaces/slack.js";
import { postQuestionPlaceholder } from "../surfaces/slack-delivery.js";
import { slackIdentity, slackThreadKey, UnresolvedSlackThread } from "../db/slack-threads.js";
import { triggerKeys } from "../agents/dispatch.js";
import { claimAgentEvent } from "../db/agent-events.js";
import { runTurn, turnRestarting } from "../surfaces/run-turn.js";
import { handleConfigCommand } from "./config-commands.js";
import { handleToolCommand, advanceToolAdd } from "./tool-commands.js";
import { handleRepoCommand } from "./repo-commands.js";
import { handleRoleCommand } from "./role-commands.js";
import { handleGithubCommand } from "./github-commands.js";
import { handleCodeCommand } from "./code-commands.js";
import { handleCodingMessage, handleCodeStart } from "./coding-handler.js";
import { handleMemoryCommand } from "./memory-commands.js";
import { handleKnowledgeCommand, type KnowledgeImportFile } from "./knowledge-commands.js";
import { handleHelpCommand } from "./help-commands.js";
import { handleStatsCommand } from "./stats-commands.js";
import { handleScheduleCommand } from "./schedule-commands.js";

/** Send an ephemeral denial message visible only to the requesting user. */
async function denyAccess(
  client: WebClient, channelId: string, userId: string, threadTs: string, requiredRole: string,
): Promise<void> {
  await client.chat.postEphemeral({
    channel: channelId,
    user: userId,
    thread_ts: threadTs,
    text: `This command requires *${requiredRole}* permissions. Ask an admin to run \`role add @you ${requiredRole}\`.`,
  });
}

// ── processIncoming: shared pipeline for DMs and mentions ──

export interface IncomingOpts {
  text: string;
  files: SlackFile[];
  channelId: string;
  channelType: "dm" | "channel";
  userId: string;
  threadTs: string;
  eventTs: string;
  eventId?: string;
  isThread: boolean;
  botUserId?: string;
  teamId?: string;
  client: WebClient;
}

/**
 * Shared incoming-message pipeline used by both DM and mention handlers.
 * Handles: validation, command routing, placeholder, thread context,
 * file downloads, agent resolution, and Q&A via handleQuestion.
 */
export async function processIncoming(opts: IncomingOpts): Promise<void> {
  const identity = await slackIdentity(opts.client, opts.teamId, opts.botUserId);
  const { eventKey } = triggerKeys(identity.botUserId, {
    workspace: identity.teamId, source: "slack", scope: opts.channelId, principal: opts.userId,
  }, { kind: "message", id: opts.eventId ?? opts.eventTs, thread: opts.threadTs, text: opts.text });
  // The envelope ID identifies retries. The message timestamp also catches a
  // second envelope for the same message, including attachment-only turns.
  const messageKey = slackThreadKey({ ...identity, channel: opts.channelId, threadTs: opts.eventTs });
  if (!claimAgentEvent(eventKey, messageKey)) return;
  opts = { ...opts, ...identity };
  const {
    text: question, files: eventFiles, channelId, channelType,
    userId, threadTs, eventTs, isThread, botUserId, client,
  } = opts;

  const hasFiles = eventFiles.length > 0;

  // Validate: need text, files, or thread context to proceed
  if (!question && !hasFiles && !isThread) {
    if (channelType === "channel") {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: "It looks like you mentioned me but didn't ask a question. How can I help?",
      });
    }
    return;
  }

  // A tool command may post its own response and return null. Always finish
  // routing here, even if a credential was submitted with a file or a newline.
  if (/^tool\s+/i.test(question)) {
    if (!/^tool\s+list$/i.test(question) && !hasRole(userId, "admin")) {
      await denyAccess(client, channelId, userId, threadTs, "admin");
      return;
    }
    const text = hasFiles || /[\r\n]/.test(question)
      ? "Send tool commands on one line without attachments."
      : await handleToolCommand(question, channelId, userId, threadTs, client);
    if (text) await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
    return;
  }

  // ── Command routing (skip when files are attached) ──
  const channelName = channelType === "dm" ? "DM" : undefined;
  const slackCtx = await getSlackContext(client, userId, channelId, channelType);

  // ── Knowledge import with attached files (must be before !hasFiles guard) ──
  if (hasFiles && question && /^knowledge\s+import/i.test(question)) {
    if (!hasRole(userId, "admin")) {
      await denyAccess(client, channelId, userId, threadTs, "admin");
      return;
    }
    const downloaded = await downloadFiles(eventFiles, client, TEXT_MIMES);
    const mdFiles: KnowledgeImportFile[] = downloaded
      .filter((f) => f.filename.endsWith(".md"))
      .map((f) => ({
        filename: f.filename,
        content: Buffer.from(f.dataUri.split(",")[1], "base64").toString("utf-8"),
      }));
    const reply = await handleKnowledgeCommand(question, channelId, userId, mdFiles);
    await client.chat.postMessage({
      channel: channelId, thread_ts: threadTs,
      text: reply || "No `.md` files found in the attachments.",
    });
    return;
  }

  if (!hasFiles && question) {
    // ── Help (open to all) ──
    const helpReply = handleHelpCommand(question, userId);
    if (helpReply) {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: helpReply });
      return;
    }

    // ── Stats (open to all, read-only) ──
    const statsReply = handleStatsCommand(question, channelId);
    if (statsReply) {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: statsReply });
      return;
    }

    // ── Admin-only: tool add conversation flow ──
    if (hasRole(userId, "admin")) {
      const addReply = await advanceToolAdd(channelId, userId, question, client, threadTs, eventTs);
      if (addReply === "__handled__") {
        return; // Already posted (e.g. OAuth button)
      }
      if (addReply) {
        await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: addReply });
        return;
      }
    }

    // ── Open to all: channel-scoped config ──
    const configReply = await handleConfigCommand(
      question, channelId, channelName ?? slackCtx.channelName, userId, client,
    );
    if (configReply) {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: configReply });
      return;
    }

    // ── Admin-only: repo commands ──
    if (/^repo\s+/i.test(question)) {
      if (!hasRole(userId, "admin")) {
        await denyAccess(client, channelId, userId, threadTs, "admin");
        return;
      }
    }
    const repoReply = await handleRepoCommand(question, channelId, userId, threadTs, client);
    if (repoReply) {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: repoReply });
      return;
    }

    // ── Role management (admin-only for add/remove, list open to all) ──
    const roleReply = await handleRoleCommand(question, channelId, userId, threadTs, client);
    if (roleReply) {
      if (roleReply.length > 0) {
        await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: roleReply });
      }
      return;
    }

    // ── GitHub PAT management (connect/disconnect/status) ──
    if (/^github\s+/i.test(question)) {
      const githubReply = await handleGithubCommand(question, channelId, channelType, userId, threadTs, client, eventTs);
      if (githubReply !== undefined) {
        if (githubReply.length > 0) {
          await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: githubReply });
        }
        return;
      }
    }

    const memoryReply = await handleMemoryCommand(question, channelId, userId);
    if (memoryReply) {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: memoryReply });
      return;
    }

    // Keep job prompts and run errors out of shared threads.
    if (/^schedule\b/i.test(question)) {
      const scheduleReply = await handleScheduleCommand(question, channelId, userId, client);
      if (scheduleReply) {
        const reply = { channel: channelId, thread_ts: threadTs, text: scheduleReply };
        if (channelType !== "dm" && /^schedule\s+show\b/i.test(question)) {
          await client.chat.postEphemeral({ ...reply, user: userId });
        } else {
          await client.chat.postMessage(reply);
        }
        return;
      }
    }

    // ── Knowledge commands (admin-only for mutations, open for list/view) ──
    if (/^knowledge\s+/i.test(question)) {
      if (!/^knowledge\s+(list|view|sources)\b/i.test(question) && !hasRole(userId, "admin")) {
        await denyAccess(client, channelId, userId, threadTs, "admin");
        return;
      }
      const knowledgeReply = await handleKnowledgeCommand(question, channelId, userId);
      if (knowledgeReply) {
        await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: knowledgeReply });
        return;
      }
    }
  }

  // ── Coding session routing (developer+ only) ──
  const saved = getCodingSession(threadTs);
  const resume = /^code\s+resume$/i.test(question);
  if (resume || (saved?.status === SessionStatus.SUSPENDED && saved.channel_id === channelId)) {
    if (!hasRole(userId, "developer")) {
      await denyAccess(client, channelId, userId, threadTs, "developer");
      return;
    }
    let text = "_I couldn't resume a saved draft for you in this thread. Check the installation, owner, repository and saved history._";
    if (saved?.status === SessionStatus.SUSPENDED && saved.user_id === userId && saved.channel_id === channelId) {
      if (!resume) {
        text = "_Your coding session is suspended. Send `code resume` to recover the last saved draft._";
      } else {
        try {
          const identity = await slackIdentity(client, opts.teamId, botUserId);
          const draft = await resumeCodingSession({ ...identity, channel: channelId, thread: threadTs, user: userId });
          text = `Resumed \`${draft.branch}\` with ${draft.files} changed files. ` +
            (draft.approved ? "Send `status` to review the draft." : "Send a message to continue planning.");
        } catch (error) {
          if (error instanceof CodingCommandPending) text = error.message;
          console.warn("[coding] Could not verify or restore the saved coding draft");
        }
      }
    }
    await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
    return;
  }
  // 1. Check if this thread has an active coding session
  const existingCodingSession = getActiveCodingSession(threadTs);
  if (existingCodingSession?.channelId === channelId) {
    if (!hasRole(userId, "developer")) {
      await denyAccess(client, channelId, userId, threadTs, "developer");
      return;
    }
    // Check for code-thread commands (status, pr, done, cancel)
    if (question) {
      const codeReply = await handleCodeCommand(question, threadTs, userId, client, channelId);
      if (codeReply) {
        await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: codeReply });
        return;
      }
    }

    // Route to coding handler
    await handleCodingMessage({
      text: question,
      files: eventFiles,
      channelId,
      userId,
      threadTs,
      eventTs,
      isThread,
      botUserId,
      client,
      slackCtx,
    });
    return;
  }

  // 2. Check if message starts with "code" command to start a new coding session
  //    Syntax: code [--agent <name>] <description>
  if (question) {
    const codeMatch = question.match(/^code\s+([\s\S]+)/i);
    if (codeMatch) {
      if (!hasRole(userId, "developer")) {
        await denyAccess(client, channelId, userId, threadTs, "developer");
        return;
      }
      let rest = codeMatch[1].trim();
      let agent: string | undefined;
      const agentMatch = rest.match(/^--agent\s+(\S+)\s*([\s\S]*)/i);
      if (agentMatch) {
        agent = agentMatch[1];
        rest = agentMatch[2].trim();
      }
      await handleCodeStart({
        description: rest || "Help me with this codebase.",
        agent,
        channelId,
        userId,
        threadTs,
        client,
        slackCtx,
        files: eventFiles,
        isThread,
        eventTs,
        botUserId,
      });
      return;
    }
  }

  // ── Post placeholder ──
  const placeholder = await postQuestionPlaceholder(client, { ...identity, channel: channelId, threadTs });
  if (!placeholder) return;
  const placeholderTs = placeholder.ts;

  try {
    // ── Thread context + thread files ──
    let threadContext: string | undefined;
    let threadFiles: SlackFile[] = [];
    if (isThread) {
      const ctx = await fetchThreadContext(
        client, channelId, threadTs, eventTs, botUserId,
      );
      threadContext = ctx.text || undefined;
      threadFiles = ctx.files;
    }

    await handleQuestion({
      client,
      teamId: opts.teamId,
      botUserId,
      channel: channelId,
      threadTs,
      placeholderTs,
      finishQuestion: placeholder.finish,
      question,
      slackCtx,
      threadContext,
      eventFiles,
      threadFiles,
    });
  } catch (error) {
    placeholder.finish();
    if (error instanceof UnresolvedSlackThread) {
      await client.chat.update({ channel: channelId, ts: placeholderTs,
        text: "_I couldn't verify this thread's saved history. I kept it intact. Ask an admin to check the Slack installation and channel mapping._" });
      return;
    }
    if (error instanceof NoUsableFiles) {
      await client.chat.update({
        channel: channelId,
        ts: placeholderTs,
        text: "_I couldn't process the attached file(s). Please try again with a supported image (PNG, JPEG, GIF, WebP) or PDF under 10 MB._",
      });
      return;
    }
    const err = error instanceof Error ? error : new Error(String(error));
    console.error(`[${channelType}] Error:`, err.message);
    if (err.stack) console.error(err.stack);
    if ("cause" in err && err.cause) console.error("[cause]", err.cause);
    // Log response body if it's an HTTP/SDK error
    const resp = (error as { response?: { status?: number; data?: unknown } }).response;
    if (resp) console.error("[response]", resp.status, JSON.stringify(resp.data));
    await client.chat.update({
      channel: channelId,
      ts: placeholderTs,
      text: "_Sorry, I ran into an issue processing your question. Please try again or rephrase._",
    });
  }
}

// ── handleQuestion: Q&A pipeline ──

class NoUsableFiles extends Error {}

export interface HandleQuestionOpts {
  client: WebClient;
  teamId?: string;
  botUserId?: string;
  channel: string;
  threadTs: string;
  placeholderTs: string;
  finishQuestion?: () => void;
  question: string;
  slackCtx: SlackContext;
  /** Pre-fetched thread context for mid-thread @mentions. */
  threadContext?: string;
  eventFiles: SlackFile[];
  threadFiles: SlackFile[];
}

/** Slack Q&A turn for mentions and DMs: builds the prompt context and hands off to the turn runner. */
export async function handleQuestion(opts: HandleQuestionOpts): Promise<void> {
  const { client, channel, threadTs, placeholderTs, question, slackCtx, threadContext, eventFiles, threadFiles } = opts;
  const surface = new SlackSurface({ client, channel, threadTs, placeholderTs, userId: slackCtx.userId,
    finishQuestion: opts.finishQuestion,
    ...await slackIdentity(client, opts.teamId, opts.botUserId) });

  // Skip the Slack lookups below when the turn can't start anyway.
  if (turnRestarting(surface.threadKey, channel)) {
    await surface.restarting();
    return;
  }

  // Resolve any Slack thread links in the question text
  let linkedThreadContext: string | undefined;
  try {
    linkedThreadContext = await fetchLinkedThreads(client, question, slackCtx, opts.botUserId);
  } catch (err) {
    console.warn("[linked-threads] Failed to fetch linked threads:", err);
  }

  await runTurn(surface, {
    question,
    // threadTs is surfaced so scheduler tools can tag jobs with their origin thread.
    context: toConversationContext({ ...slackCtx, threadTs, threadContext, linkedThreadContext }),
    prepareAttachments: async (sessionId) => {
      const attached = threadFiles.length ? attachedFiles("qa", surface.threadKey, sessionId) : undefined;
      const { files, keys, reused } = await downloadTurnFiles(client, eventFiles, threadFiles, attached);
      if (!question && !files.length && !reused && !threadContext) throw new NoUsableFiles();
      return {
        files,
        question: question || (files.length || reused ? "What is in this file?" : "Can you help with this?"),
        onSuccess: () => rememberFiles("qa", surface.threadKey, sessionId, keys),
      };
    },
  });
}
