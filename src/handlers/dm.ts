import type { AllMiddlewareArgs, SlackEventMiddlewareArgs } from "@slack/bolt";
import type { SlackFile } from "../utils/slack-files.js";
import { slackQuestion } from "../utils/slack-context.js";
import { processIncoming } from "./shared.js";

type MessageArgs = SlackEventMiddlewareArgs<"message"> & AllMiddlewareArgs;

export async function handleDm({ event, body, client, context }: MessageArgs): Promise<void> {
  if (event.channel_type !== "im") return;
  if ("subtype" in event && event.subtype === "bot_message") return;
  if ("bot_id" in event) return;

  const eventFiles: SlackFile[] =
    "files" in event && Array.isArray((event as unknown as { files?: unknown[] }).files)
      ? ((event as unknown as { files: SlackFile[] }).files)
      : [];

  const botUserId = context.botUserId;
  const question = slackQuestion(event, botUserId);

  const userId = "user" in event ? event.user : undefined;
  if (!userId) return;

  if (!question && eventFiles.length === 0) return;

  const isThread = "thread_ts" in event && !!event.thread_ts;
  const threadTs = isThread ? (event.thread_ts as string) : event.ts;

  await processIncoming({
    text: question,
    files: eventFiles,
    channelId: event.channel,
    channelType: "dm",
    userId,
    threadTs,
    eventTs: event.ts,
    eventId: body.event_id,
    isThread,
    botUserId,
    teamId: context.teamId,
    client,
  });
}
