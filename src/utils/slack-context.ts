import type { WebClient } from "@slack/web-api";
import type { SlackFile } from "./slack-files.js";
import type { ConversationContext, SurfaceTraits } from "../conversation-context.js";

/** Slack appends its MCP attribution block to the plain text too. Strip only
 * the matching footer so an exact command such as "status" stays a command. */
export function slackQuestion(event: { type: string; text?: string; blocks?: unknown }, botUserId?: string): string {
  let text = event.text?.trim() ?? "";
  const footer = Array.isArray(event.blocks) ? event.blocks.at(-1) : undefined;
  if (footer?.type === "context" && footer.block_id === "mcp_attribution_footer" && footer.elements?.length === 1) {
    const element = footer.elements[0];
    const suffix = /(?:^|\s)(\*Sent using\* <@[A-Z0-9]+>)$/.exec(text);
    if (suffix && element?.type === "mrkdwn" && element.text === suffix[1]) {
      text = text.slice(0, suffix.index).trimEnd();
    }
  }
  return botUserId ? text.replace(new RegExp(`<@${botUserId}>\\s*`, "g"), "").trim() : text;
}

export interface SlackContext {
  userId: string;
  userName: string;
  userDisplayName: string;
  userTitle: string;
  userStatusText: string;
  channelId: string;
  channelName: string;
  channelTopic: string;
  channelPurpose: string;
  channelType: "dm" | "channel";
  /** The Slack thread this session belongs to — surfaced so scheduler tools can tag jobs. */
  threadTs?: string;
  customPrompt?: string;
  threadContext?: string;
  linkedThreadContext?: string;
}

export const SLACK_SURFACE: SurfaceTraits = {
  name: "Slack",
  messageNoun: "Slack messages",
  formattingRules: [
    "Tables render as native Slack tables only when standalone: blank line before and after, never inside a list item or code fence.",
  ],
};

/** Check the named person, not the bot's own is_member flag. Never infer access from a pasted ID. */
export async function isConversationMember(client: WebClient, channel: string, userId: string): Promise<boolean> {
  if (!channel || !userId) return false;
  const seen = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const page = await client.conversations.members({ channel, limit: 200, cursor });
      if (!page.ok || !Array.isArray(page.members)) return false;
      if (page.members.includes(userId)) return true;
      cursor = page.response_metadata?.next_cursor;
      if (!cursor || seen.has(cursor)) return false;
      seen.add(cursor);
    } while (cursor);
  } catch {
    console.warn("[slack] Could not verify conversation membership");
  }
  return false;
}

/** Map Slack's user/channel/thread details into the surface-neutral prompt context. */
export function toConversationContext(ctx: SlackContext): ConversationContext {
  return {
    surface: SLACK_SURFACE,
    requester: {
      id: ctx.userId,
      name: ctx.userName,
      title: ctx.userTitle,
      status: ctx.userStatusText,
    },
    place: {
      label: "Channel",
      id: ctx.channelId,
      name: ctx.channelName,
      kind: ctx.channelType,
      topic: ctx.channelTopic,
      purpose: ctx.channelPurpose,
    },
    threadId: ctx.threadTs,
    customPrompt: ctx.customPrompt,
    priorConversation: ctx.threadContext,
    linkedConversation: ctx.linkedThreadContext,
  };
}

export async function getSlackContext(
  client: WebClient,
  userId: string,
  channelId: string,
  channelType: "dm" | "channel"
): Promise<SlackContext> {
  const ctx: SlackContext = {
    userId,
    userName: "Unknown",
    userDisplayName: "",
    userTitle: "",
    userStatusText: "",
    channelId,
    channelName: channelType === "dm" ? "Direct Message" : "unknown-channel",
    channelTopic: "",
    channelPurpose: "",
    channelType,
  };

  // Fetch user profile
  try {
    const userInfo = await client.users.info({ user: userId });
    if (userInfo.user) {
      ctx.userName = userInfo.user.profile?.real_name ?? userInfo.user.name ?? "Unknown";
      ctx.userDisplayName = userInfo.user.profile?.display_name ?? "";
      ctx.userTitle = userInfo.user.profile?.title ?? "";
      ctx.userStatusText = userInfo.user.profile?.status_text ?? "";
    }
  } catch (err) {
    console.warn("Failed to fetch user info:", err);
  }

  // Fetch channel info (skip for DMs)
  if (channelType === "channel") {
    try {
      const chanInfo = await client.conversations.info({ channel: channelId });
      if (chanInfo.channel && "name" in chanInfo.channel) {
        ctx.channelName = chanInfo.channel.name ?? ctx.channelName;
        // topic and purpose contain useful context about what the channel is for
        const chan = chanInfo.channel as Record<string, unknown>;
        const topic = chan.topic as { value?: string } | undefined;
        const purpose = chan.purpose as { value?: string } | undefined;
        ctx.channelTopic = topic?.value ?? "";
        ctx.channelPurpose = purpose?.value ?? "";
      }
    } catch (err) {
      console.warn("Failed to fetch channel info:", err);
    }
  }

  return ctx;
}

// Max characters of thread context to include in the prompt
const MAX_THREAD_CONTEXT_CHARS = 3000;

export interface ThreadContextResult {
  text: string;
  files: SlackFile[];
}

/** Only a thread lookup needs the message registry. Filter before collecting text or files. */
async function contextMessages<T extends { ts?: string; text?: string }>(channel: string, messages: T[]) {
  const { setupMessageIds } = await import("../db/slack-threads.js");
  const hidden = setupMessageIds(channel, messages.flatMap(m => m.ts ? [m.ts] : []));
  return messages.filter(msg => {
    if (msg.ts && hidden.has(msg.ts)) return false;
    // Older messages and linked threads may mention a different bot.
    const text = msg.text?.replace(/<@[A-Z0-9]+>\s*/gi, "").trimStart() ?? "";
    return !/^(?:tool\s+(?:set-key|set-client|auth-code)|github\s+connect)\b/i.test(text);
  });
}

/**
 * Fetch the preceding messages in a Slack thread and format them as context.
 * Includes bot messages (labeled as "Bot") and excludes only the current
 * message (identified by currentTs).
 * Also collects file attachments (images/PDFs) from thread messages.
 * Returns formatted text + files, or empty result if no thread or no messages.
 */
export async function fetchThreadContext(
  client: WebClient,
  channelId: string,
  threadTs: string,
  currentTs: string,
  botUserId?: string
): Promise<ThreadContextResult> {
  try {
    const result = await client.conversations.replies({
      channel: channelId,
      ts: threadTs,
      limit: 50,  // reasonable cap
    });

    const messages = await contextMessages(channelId, result.messages ?? []);

    // Build a user ID -> display name cache from the thread
    const userNames = new Map<string, string>();

    const lines: string[] = [];
    const threadFiles: SlackFile[] = [];

    for (const msg of messages) {
      // Skip the current message (the one that tagged the bot)
      if (msg.ts === currentTs) continue;

      // Collect file attachments from thread messages
      const msgAny = msg as Record<string, unknown>;
      if (Array.isArray(msgAny.files)) {
        for (const f of msgAny.files) {
          const sf = f as SlackFile;
          if (sf.url_private && sf.mimetype && sf.name) {
            threadFiles.push(sf);
          }
        }
      }

      // Skip messages without text for the text context
      if (!msg.text) continue;

      // Resolve display name (human user or bot)
      let name = "Unknown";
      if (msg.bot_id || (botUserId && msg.user === botUserId)) {
        name = "Bot";
      } else if (msg.user) {
        if (userNames.has(msg.user)) {
          name = userNames.get(msg.user)!;
        } else {
          try {
            const info = await client.users.info({ user: msg.user });
            const resolved = info.user?.profile?.real_name ?? info.user?.name ?? "Unknown";
            userNames.set(msg.user, resolved);
            name = resolved;
          } catch {
            userNames.set(msg.user, "Unknown");
          }
        }
      }

      lines.push(`${name}: ${msg.text}`);
    }

    let combined = "";
    if (lines.length > 0) {
      combined = lines.join("\n");
      // Truncate from the beginning if too long (keep the most recent messages)
      if (combined.length > MAX_THREAD_CONTEXT_CHARS) {
        // Keep the tail (most recent messages)
        combined = combined.slice(-MAX_THREAD_CONTEXT_CHARS);
        // Clean up partial first line
        const firstNewline = combined.indexOf("\n");
        if (firstNewline > 0) {
          combined = "...\n" + combined.slice(firstNewline + 1);
        }
      }
    }

    return { text: combined, files: threadFiles };
  } catch (err) {
    console.warn("Failed to fetch thread context:", err);
    return { text: "", files: [] };
  }
}

// ── Linked thread resolution ──

/**
 * Slack formats URLs in message text as `<https://...|label>` or `<https://...>`.
 * This regex matches Slack thread/message URLs in either format.
 * Captures: channel ID and the "p"-prefixed timestamp (no dot).
 *
 * Formats handled:
 *   https://WORKSPACE.slack.com/archives/C123ABC/p1234567890123456
 *   https://app.slack.com/client/T.../C123ABC/p1234567890123456
 */
const SLACK_LINK_RE =
  /<(https?:\/\/[^|>]+slack\.com\/(?:archives|client\/T[A-Z0-9]+)\/([A-Z][A-Z0-9]+)\/p(\d+))[^>]*>/gi;

/**
 * Convert Slack's "p"-prefixed timestamp (e.g. "1234567890123456")
 * to the dotted format used by the API (e.g. "1234567890.123456").
 */
function pTimestampToTs(p: string): string {
  // Slack p-timestamps are the ts with the dot removed.
  // The dot is always after the first 10 digits.
  if (p.length <= 10) return p;
  return `${p.slice(0, 10)}.${p.slice(10)}`;
}

interface ParsedSlackLink {
  url: string;
  channelId: string;
  messageTs: string;
}

/**
 * Extract Slack thread/message links from a message text string.
 */
export function parseSlackLinks(text: string): ParsedSlackLink[] {
  const links: ParsedSlackLink[] = [];
  const seen = new Set<string>();

  let match;
  while ((match = SLACK_LINK_RE.exec(text)) !== null) {
    const url = match[1];
    const channelId = match[2];
    const messageTs = pTimestampToTs(match[3]);
    const key = `${channelId}:${messageTs}`;
    if (!seen.has(key)) {
      seen.add(key);
      links.push({ url, channelId, messageTs });
    }
  }

  return links;
}

// Max characters per linked thread context
const MAX_LINKED_THREAD_CHARS = 3000;

/**
 * Fetch context from Slack thread/message links found in the question text.
 * Returns formatted context string, or undefined if no links or all fetches fail.
 */
export async function fetchLinkedThreads(
  client: WebClient,
  text: string,
  audience: Pick<SlackContext, "channelId" | "channelType" | "userId">,
  botUserId?: string,
): Promise<string | undefined> {
  const links = parseSlackLinks(text);
  if (links.length === 0) return undefined;

  // Cap at 3 links to avoid excessive API calls
  const toFetch = links.slice(0, 3);
  const sections: string[] = [];

  for (const link of toFetch) {
    try {
      // The bot may belong to conversations the audience can't read. In a
      // shared thread only expand links from that conversation. In a 1:1 DM
      // the requester is the sole recipient, so check their source membership.
      if (link.channelId !== audience.channelId &&
          (audience.channelType !== "dm" || !await isConversationMember(client, link.channelId, audience.userId))) {
        continue;
      }
      // First, try to get the message itself to determine if it's a thread parent
      const result = await client.conversations.replies({
        channel: link.channelId,
        ts: link.messageTs,
        limit: 50,
      });

      const messages = await contextMessages(link.channelId, result.messages ?? []);
      if (messages.length === 0) continue;

      // Resolve channel name for context
      let channelLabel = link.channelId;
      try {
        const chanInfo = await client.conversations.info({ channel: link.channelId });
        if (chanInfo.channel && "name" in chanInfo.channel) {
          channelLabel = `#${chanInfo.channel.name}`;
        }
      } catch {
        // Can't resolve name — use ID
      }

      // Build a user ID -> display name cache
      const userNames = new Map<string, string>();
      const lines: string[] = [];

      for (const msg of messages) {
        if (msg.bot_id) continue;
        if (botUserId && msg.user === botUserId) continue;
        if (!msg.text) continue;

        let name = "Unknown";
        if (msg.user) {
          if (userNames.has(msg.user)) {
            name = userNames.get(msg.user)!;
          } else {
            try {
              const info = await client.users.info({ user: msg.user });
              const resolved = info.user?.profile?.real_name ?? info.user?.name ?? "Unknown";
              userNames.set(msg.user, resolved);
              name = resolved;
            } catch {
              userNames.set(msg.user, "Unknown");
            }
          }
        }

        lines.push(`${name}: ${msg.text}`);
      }

      if (lines.length === 0) continue;

      let combined = lines.join("\n");
      if (combined.length > MAX_LINKED_THREAD_CHARS) {
        combined = combined.slice(-MAX_LINKED_THREAD_CHARS);
        const firstNewline = combined.indexOf("\n");
        if (firstNewline > 0) {
          combined = "...\n" + combined.slice(firstNewline + 1);
        }
      }

      sections.push(`[Linked thread from ${channelLabel}]\n${combined}`);
    } catch (err) {
      console.warn(`Failed to fetch linked thread ${link.channelId}/${link.messageTs}:`, err);
    }
  }

  if (sections.length === 0) return undefined;
  return sections.join("\n\n");
}
