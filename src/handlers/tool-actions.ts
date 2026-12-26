import type { App, BlockAction, ButtonAction } from "@slack/bolt";
import { Action, OAUTH_COMPLETE_MODAL_CALLBACK } from "../constants.js";
import { getToolFromDb, hasRole } from "../sessions.js";
import { restartServer } from "../opencode-server.js";
import { completeOAuthExchange } from "./tool-commands.js";
import {
  openConfigureModal, retryConfigureModal, saveConfigureSubmission, TOOL_CONFIGURE_MODAL_CALLBACK,
} from "./tool-configure.js";

/** Buttons can be in shared channels. Recheck the current user on every click and submission. */
export function registerToolActions(app: App) {
  // OAuth Complete button → open modal
  app.action<BlockAction<ButtonAction>>(Action.OAUTH_COMPLETE, async ({ action, ack, body, client }) => {
    await ack();
    if (!hasRole(body.user.id, "admin") || !action.value) return;
    const toolName = action.value;
    const triggerId = body.trigger_id;
    if (!triggerId) return;

    const channel = body.channel?.id;
    const threadTs = body.message?.thread_ts ?? body.message?.ts;
    const tool = getToolFromDb(toolName);
    if (!channel || !threadTs || !tool?.enabled || tool.auth_type !== "oauth") return;

    await client.views.open({
      trigger_id: triggerId,
      view: {
        type: "modal",
        callback_id: OAUTH_COMPLETE_MODAL_CALLBACK,
        private_metadata: JSON.stringify({ toolName, channelId: channel, threadTs, revision: tool.revision }),
        title: { type: "plain_text", text: "Complete OAuth" },
        submit: { type: "plain_text", text: "Authorize" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `Complete OAuth authorization for *${toolName}*.\nPaste the code and state from the redirect page.`,
            },
          },
          {
            type: "input",
            block_id: "code_block",
            label: { type: "plain_text", text: "Authorization Code" },
            element: {
              type: "plain_text_input",
              action_id: "code_input",
              placeholder: { type: "plain_text", text: "Paste the authorization code" },
            },
          },
          {
            type: "input",
            block_id: "state_block",
            label: { type: "plain_text", text: "State" },
            element: {
              type: "plain_text_input",
              action_id: "state_input",
              placeholder: { type: "plain_text", text: "Paste the state value" },
            },
            optional: true,
          },
        ],
      },
    });
  });

  // OAuth Complete modal submission
  app.view(OAUTH_COMPLETE_MODAL_CALLBACK, async ({ ack, view, body, client }) => {
    if (!hasRole(body.user.id, "admin")) {
      await ack();
      return;
    }
    const code = view.state.values.code_block.code_input.value?.trim();
    const oauthState = view.state.values.state_block.state_input.value?.trim();
    const { toolName, channelId, threadTs, revision } = JSON.parse(view.private_metadata);
    if (getToolFromDb(toolName)?.revision !== revision || !revision) {
      await ack({ response_action: "errors", errors: { code_block: "Tool changed. Start authorization again." } });
      return;
    }

    if (!code) {
      await ack({
        response_action: "errors",
        errors: { code_block: "Please enter the authorization code." },
      });
      return;
    }

    await ack();

    await completeOAuthExchange(toolName, code, oauthState || undefined, client, channelId, threadTs);
  });

  // "Configure tools" button → open the tool-allowlist modal
  app.action<BlockAction<ButtonAction>>(Action.TOOL_CONFIGURE, async ({ action, ack, body, client }) => {
    await ack();
    if (!hasRole(body.user.id, "admin") || !action.value) return;
    const toolName = action.value;
    const triggerId = body.trigger_id;
    if (!triggerId) return;
    await openConfigureModal(client, triggerId, toolName);
  });

  // Retry button inside the configure modal
  app.action<BlockAction<ButtonAction>>(Action.TOOL_CONFIGURE_RETRY, async ({ action, ack, body, client }) => {
    await ack();
    if (!hasRole(body.user.id, "admin") || !action.value) return;
    const toolName = action.value;
    const viewId = body.view?.id;
    if (viewId) await retryConfigureModal(client, viewId, toolName);
  });

  // Configure-tools modal submission → save allowlist + restart
  app.view(TOOL_CONFIGURE_MODAL_CALLBACK, async ({ ack, view, body, client }) => {
    await ack();
    if (!hasRole(body.user.id, "admin")) return;
    const result = saveConfigureSubmission(view);
    if (!result) return;
    const { toolName, selected, all } = result;
    const elapsed = await restartServer();
    const summary = all.length > 0 && selected.length === all.length
      ? `all ${all.length} tools`
      : `${selected.length} of ${all.length} tools${selected.length ? " (" + selected.join(", ") + ")" : ""}`;
    const userId = body.user.id;
    const dm = await client.conversations.open({ users: userId });
    if (dm.channel?.id) {
      await client.chat.postMessage({
        channel: dm.channel.id,
        text: `:gear: \`${toolName}\` now exposes ${summary}. Tool configuration refreshed. _(took ${elapsed.toFixed(1)}s)_`,
      });
    }
  });
}
