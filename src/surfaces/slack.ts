/**
 * Slack Q&A surface: a turn is answered by editing a placeholder message in
 * the thread, with throttled progress edits and a "still working — keep
 * going?" prompt (Stop / Keep going buttons) once the turn runs long.
 */
import type { WebClient } from "@slack/web-api";
import type { KnownBlock } from "@slack/types";
import { Action, TURN_SLOW_CHECK_MS } from "../constants.js";
import { askForShorterResponse, type AskQuestionOpts } from "../agents/client.js";
import { getRun } from "../run-registry.js";
import { listJobs, getJobById, reassignJobOwner } from "../db/jobs.js";
import { runJob } from "../job-runner.js";
import { isHarness } from "../agents/runtime.js";
import { slackThreadKey, type SlackThread } from "../db/slack-threads.js";
import { createProgressUpdater } from "../utils/progress.js";
import { formatResponse, plainSlackParts } from "../utils/formatting.js";
import { stageSlackReply, deliverSlackReply, discardSlackReply, messageTooLong } from "./slack-delivery.js";
import type { Surface } from "./types.js";

export interface SlackSurfaceOpts extends SlackThread {
  client: WebClient;
  placeholderTs: string;
  /** Hand the placeholder to final delivery or retire it before a terminal edit. */
  finishQuestion?: () => void;
  /** The requester; scheduled jobs created during the turn are reassigned to them. */
  userId?: string;
}

export class SlackSurface implements Surface {
  private pendingId?: string;
  readonly kind = "slack";
  readonly threadKey: string;
  readonly scopeId: string;
  readonly runKey: string;

  private readonly progressUpdater;
  private slowCheckTimer?: ReturnType<typeof setTimeout>;
  private slowCheckTs?: string;
  private jobIdsBefore = new Set<string>();

  constructor(private readonly opts: SlackSurfaceOpts) {
    this.threadKey = slackThreadKey(opts);
    this.scopeId = opts.channel;
    // The Stop / Keep going buttons carry this value back to src/index.ts.
    this.runKey = slackThreadKey({ ...opts, threadTs: opts.placeholderTs });
    this.progressUpdater = createProgressUpdater(opts.client, opts.channel, opts.placeholderTs);
  }

  async restarting(): Promise<void> {
    this.opts.finishQuestion?.();
    await this.updatePlaceholder("_I'm reconfiguring right now. Please try again in a few seconds._");
  }

  async queued(): Promise<void> {
    await this.updatePlaceholder("_I'll get to this once I've finished the answer above..._");
  }

  progress(status: string): void {
    this.progressUpdater.update(status);
  }

  begin(): void {
    // Snapshot existing jobs so we can detect any the agent creates during this
    // session and correct their (model-supplied) owner to the real requester.
    this.jobIdsBefore = new Set(listJobs().map((j) => j.id));
    this.slowCheckTimer = setTimeout(() => { void this.postSlowCheck(); }, TURN_SLOW_CHECK_MS);
  }

  async end(): Promise<void> {
    clearTimeout(this.slowCheckTimer);
    await this.progressUpdater.stop();
    if (this.slowCheckTs) {
      await this.opts.client.chat.delete({ channel: this.opts.channel, ts: this.slowCheckTs }).catch(() => {});
    }
  }

  async stopped(): Promise<void> {
    this.opts.finishQuestion?.();
    if (this.pendingId) discardSlackReply(this.pendingId);
    await this.progressUpdater.stop();
    await this.updatePlaceholder("_Stopped at your request._");
  }

  private render(markdown: string, capped: boolean) {
    return capped
      ? `:warning: _I hit my time limit before finishing the research, so this is my best answer from what I gathered — it may be incomplete._\n\n${markdown}`
      : markdown;
  }

  stageReply(markdown: string, { sessionId, capped }: { sessionId: string; capped: boolean }): void {
    const { teamId, botUserId, channel, threadTs, placeholderTs } = this.opts;
    this.pendingId = stageSlackReply({ teamId, botUserId, channel, threadTs, placeholderTs, sessionId },
      this.render(markdown, capped));
    this.opts.finishQuestion?.();
  }

  async reply(markdown: string, { sessionId, capped }: { sessionId: string; capped: boolean }): Promise<void> {
    const { client, channel, threadTs, placeholderTs, userId } = this.opts;
    const analytics = userId ? { userId, channelId: channel, threadKey: this.threadKey } : undefined;
    if (this.pendingId) {
      await deliverSlackReply(client, this.pendingId, replace => askForShorterResponse({
        sessionId, analytics, onCommit: answer => replace(this.render(answer.text.trim(), capped)),
      }));
    } else {
      this.opts.finishQuestion?.();
      const rawMarkdown = this.render(markdown, capped);
      await safePostResponse({ client, channel, threadTs, placeholderTs, rawMarkdown, qa: { sessionId, analytics } });
    }

    // If the agent scheduled a job this session, its owner (created_by) was
    // model-supplied and may be wrong. Correct it to the real requester and fire
    // the deferred review run so the confirmation DM reaches the right person.
    if (!isHarness(sessionId)) await reconcilePendingJobOwnership(this.jobIdsBefore, userId, threadTs, client);
  }

  private async updatePlaceholder(text: string): Promise<void> {
    await this.opts.client.chat.update({ channel: this.opts.channel, ts: this.opts.placeholderTs, text });
  }

  private async postSlowCheck(): Promise<void> {
    const { client, channel, threadTs } = this.opts;
    const runKey = this.runKey;
    try {
      const posted = await client.chat.postMessage({
        channel,
        thread_ts: threadTs,
        text: "Still working on this — it's a big one. Keep going?",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: ":hourglass_flowing_sand: _Still working on this — it's a big one. Keep going?_" } },
          {
            type: "actions",
            elements: [
              { type: "button", text: { type: "plain_text", text: "Keep going" }, style: "primary", action_id: Action.RUN_KEEP_WAITING, value: runKey },
              { type: "button", text: { type: "plain_text", text: "Stop" }, action_id: Action.RUN_STOP, value: runKey },
            ],
          },
        ],
      });
      this.slowCheckTs = posted.ts;
      if (!getRun(runKey)) {
        // Turn finished while we were posting — clean up immediately.
        if (posted.ts) await client.chat.delete({ channel, ts: posted.ts }).catch(() => {});
      }
    } catch (err) {
      console.warn("[run-control] Failed to post slow-check message:", err);
    }
  }
}

/**
 * Jobs created conversationally record a model-supplied owner (see the
 * scheduler MCP) and are flagged owner_pending with their first run deferred.
 * After the session, reassign any such new job to the authoritative requesting
 * user and fire its review run — the review posts only to the owner's DM
 * (probation), so this both fixes ownership and routes the confirmation DM
 * to the person who actually asked.
 *
 * Attribution: a new owner_pending job is claimed by this session when its
 * recorded thread_ts matches this thread (the reliable case — there is exactly
 * one Thread ID in context, so the model can't confuse it the way it confuses
 * user IDs). Jobs stamped with a *different* thread belong to a concurrent
 * session and are left alone. A job with no thread falls back to the
 * "created during this session's window" heuristic.
 */
async function reconcilePendingJobOwnership(
  before: Set<string>,
  userId: string | undefined,
  threadTs: string,
  client: WebClient,
): Promise<void> {
  if (!userId) return;
  let pending;
  try {
    pending = listJobs().filter((j) => {
      if (!j.owner_pending || before.has(j.id)) return false;
      // Thread-tagged jobs: claim only our own thread's, ignore other threads'.
      if (j.thread_ts) return j.thread_ts === threadTs;
      // Untagged (model omitted Thread ID): fall back to the session window.
      return true;
    });
  } catch (err) {
    console.error("[jobs] ownership reconcile: listJobs failed:", err);
    return;
  }
  for (const job of pending) {
    try {
      if (job.created_by !== userId) {
        console.log(`[jobs] correcting owner of ${job.name}: ${job.created_by} -> ${userId}`);
      }
      reassignJobOwner(job.id, userId);
      const fresh = getJobById(job.id);
      if (fresh?.enabled) {
        // Fire-and-forget: the review run spawns its own session and DMs the owner.
        runJob(fresh, client).catch((err) =>
          console.error(`[jobs] deferred review run for ${fresh.name} failed:`, err),
        );
      }
    } catch (err) {
      console.error(`[jobs] ownership reconcile failed for ${job.name}:`, err);
    }
  }
}

// ── Safe Slack posting (catches msg_too_long and falls back) ──

export interface SafePostOpts {
  client: WebClient;
  channel: string;
  threadTs: string;
  placeholderTs: string;
  rawMarkdown: string;
  /** Only Q&A can be summarized. Reviewers must see the entire coding plan. */
  qa?: Pick<AskQuestionOpts, "sessionId" | "analytics">;
  actionButtons?: KnownBlock;
}

export async function safePostResponse(opts: SafePostOpts): Promise<void> {
  const { client, channel, threadTs, placeholderTs, rawMarkdown, actionButtons } = opts;
  let messages = formatResponse(rawMarkdown);
  if (actionButtons) {
    const last = messages.at(-1)!;
    if (last.blocks.length >= 50) messages.push({ text: "", blocks: [actionButtons] });
    else last.blocks.push(actionButtons);
  }

  let qa = opts.qa;
  let original = rawMarkdown;
  for (let i = 0; i < messages.length; i++) {
    const part = messages[i];
    try {
      if (i === 0) await client.chat.update({ ...part, channel, ts: placeholderTs });
      else await client.chat.postMessage({ ...part, channel, thread_ts: threadTs });
    } catch (err) {
      if (!messageTooLong(err)) throw err;
      const shorter = i === 0 && qa ? await askForShorterResponse(qa) : undefined;
      qa = undefined;
      if (shorter) {
        original = shorter;
        messages = formatResponse(shorter);
      } else {
        // Parts already posted must stay in place, including the first update.
        const replacement = plainSlackParts(part, messages.length === 1 ? original : undefined);
        messages.splice(i, 1, ...replacement);
      }
      i--;
    }
  }
}
