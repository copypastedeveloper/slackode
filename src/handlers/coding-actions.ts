import type { App, BlockAction, ButtonAction } from "@slack/bolt";
import { Action, BlockPrefix, CODING_CHOICES_PER_ROW } from "../constants.js";
import { claimCodingPR, decideCodingPlan, getCodingSession, hasRole } from "../sessions.js";
import { handleCancel, handlePR, handleStatus } from "./code-commands.js";
import { handleApprove, handleRevise, resumeCodingSelection } from "./coding-handler.js";

/** All coding buttons share the same Slack thread and developer checks. */
export function registerCodingActions(app: App) {
  const ids = [
    Action.CODING_STATUS, Action.CODING_PR, Action.CODING_DONE, Action.CODING_APPROVE,
    Action.CODING_REVISE, Action.CODING_CANCEL,
    ...Array.from({ length: CODING_CHOICES_PER_ROW }, (_, i) => Action.SELECT_REPO_PREFIX + i),
    ...Array.from({ length: CODING_CHOICES_PER_ROW }, (_, i) => Action.SELECT_AGENT_PREFIX + i),
  ];
  for (const id of ids) {
    app.action<BlockAction<ButtonAction>>(id, async ({ ack, action, body, client }) => {
      await ack();
      const channel = body.channel?.id;
      const user = body.user.id;
      const { value, block_id: block } = action;
      if (!channel || !value || action.type !== "button") return;
      const repo = id.startsWith(Action.SELECT_REPO_PREFIX);
      const agent = id.startsWith(Action.SELECT_AGENT_PREFIX);
      const thread = value;
      if (body.message?.thread_ts && body.message.thread_ts !== thread) return;
      const session = getCodingSession(thread);
      if (session && session.channel_id !== channel) return;
      if (!hasRole(user, "developer")) {
        await client.chat.postEphemeral({ channel, user, thread_ts: thread,
          text: "This action requires *developer* permissions. Ask an admin to run `role add @you developer`." });
        return;
      }
      if (repo || agent) return resumeCodingSelection(thread, channel, user, block, id);
      if (!session || !block) return;
      if (id === Action.CODING_APPROVE) return handleApprove(thread, user, client, channel, block);
      if (id === Action.CODING_REVISE) return handleRevise(thread, user, client, channel, block);

      let text: string;
      if (id === Action.CODING_STATUS) {
        text = await handleStatus(thread);
      } else if (id === Action.CODING_CANCEL) {
        const current = block.startsWith(BlockPrefix.CODING_PLAN)
          ? decideCodingPlan(thread, channel, block, "cancel")
          : claimCodingPR(thread, channel, block);
        if (!current) return;
        text = await handleCancel(thread, user);
      } else {
        if (!claimCodingPR(thread, channel, block)) return;
        text = await handlePR(thread, user, undefined, id === Action.CODING_DONE);
      }
      await client.chat.postMessage({ channel, thread_ts: thread, text });
    });
  }
}
