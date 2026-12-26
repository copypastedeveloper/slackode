/**
 * Slack Q&A surface: a turn is answered by editing a placeholder message in
 * the thread, with throttled progress edits and a "still working — keep
 * going?" prompt (Stop / Keep going buttons) once the turn runs long.
 */
import type { WebClient } from "@slack/web-api";
import type { KnownBlock } from "@slack/types";
import { Action, TURN_SLOW_CHECK_MS } from "../constants.js";
import { askForShorterResponse, type AskQuestionOpts } from "../agents/client.js";
import { MIGRATION_NOTICE } from "../agents/runtime.js";
import { getRun } from "../run-registry.js";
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
  /** Attribute any follow-up shortening call to the requester. */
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

  constructor(private readonly opts: SlackSurfaceOpts) {
    this.threadKey = slackThreadKey(opts);
    this.scopeId = opts.channel;
    // The Stop / Keep going buttons carry this value back to src/index.ts.
    this.runKey = slackThreadKey({ ...opts, threadTs: opts.placeholderTs });
    this.progressUpdater = createProgressUpdater(opts.client, opts.channel, opts.placeholderTs);
  }

  async queued(): Promise<void> {
    await this.updatePlaceholder("_I'll get to this once I've finished the answer above..._");
  }

  progress(status: string): void {
    this.progressUpdater.update(status);
  }

  begin(): void {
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
      // The notice is added after inference, so it isn't in the model's history.
      const notice = markdown.startsWith(MIGRATION_NOTICE) ? MIGRATION_NOTICE : "";
      await deliverSlackReply(client, this.pendingId, replace => askForShorterResponse({
        sessionId, analytics, onCommit: answer => replace(this.render(notice + answer.text.trim(), capped)),
      }));
    } else {
      this.opts.finishQuestion?.();
      const rawMarkdown = this.render(markdown, capped);
      await safePostResponse({ client, channel, threadTs, placeholderTs, rawMarkdown, qa: { sessionId, analytics } });
    }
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
