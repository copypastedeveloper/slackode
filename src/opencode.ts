import {
  createOpencodeClient,
  type OpencodeClient,
} from "@opencode-ai/sdk";
import { turnPrefix } from "./context-prefix.js";
import type { AskQuestionOpts, AskResult } from "./agents/client.js";
import { REQUEST_TIMEOUT_MS } from "./constants.js";
import { openStream, streamAnswer, type StreamResult, streamMetrics } from "./opencode-stream.js";
import { recordTurn, type TurnOutcome } from "./db/turns.js";

let client: OpencodeClient;
let baseUrl: string;

export function initOpencode(url: string): void {
  baseUrl = url;
  client = createOpencodeClient({
    baseUrl,
    fetch: (request: Request) =>
      globalThis.fetch(request, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
  });
}

export function getClient(): OpencodeClient {
  if (!client) {
    throw new Error("OpenCode client not initialized. Call initOpencode() first.");
  }
  return client;
}

export function getBaseUrl(): string {
  if (!baseUrl) {
    throw new Error("OpenCode client not initialized. Call initOpencode() first.");
  }
  return baseUrl;
}

/**
 * Best-effort server-side abort of a session's in-flight work. Without this,
 * a client-side give-up (watchdog, job timeout, user Stop) leaves the agent
 * running on the shared server — burning tokens and holding a live session
 * (observed in prod: a hung watcher accumulated a session per run).
 */
export async function abortOpenCode(sessionId: string, activeClient?: OpencodeClient): Promise<void> {
  try {
    await (activeClient ?? getClient()).session.abort({ path: { id: sessionId } });
  } catch (err) {
    console.warn(`[opencode] Server-side abort failed for ${sessionId}:`, err instanceof Error ? err.message : err);
  }
}

export async function createSession(title: string, directory?: string): Promise<string> {
  const result = await getClient().session.create({
    body: { title },
    ...(directory ? { query: { directory } } : {}),
  });

  if (!result.data) {
    throw new Error(`Failed to create session: ${JSON.stringify(result.error)}`);
  }

  return result.data.id;
}

/**
 * False only when OpenCode positively reports the session as gone (404) — e.g.
 * its DB was restored from a snapshot older than the session. Errors of any
 * other kind count as "exists" so a blip never discards a live thread.
 */
export async function sessionExists(sessionId: string): Promise<boolean> {
  try {
    const result = await getClient().session.get({ path: { id: sessionId } });
    return result.response?.status !== 404;
  } catch {
    return true;
  }
}

/**
 * After a capped turn is aborted, ask the same session to answer with whatever
 * it has gathered — no more tool calls, short deadline. The session retains the
 * full research context, so this recovers most of the value of a turn that ran
 * out of time (observed in prod: capped turns routinely completed fine answers
 * minutes after the watchdog discarded them). Preserve recovery usage even on an empty answer.
 */
async function salvageBestEffortAnswer(
  activeClient: OpencodeClient,
  activeBaseUrl: string,
  sessionId: string,
  agent?: string,
): Promise<StreamResult | undefined> {
  const SALVAGE_TIMEOUT_MS = 2 * 60 * 1000;
  try {
    const { sseClient, stream: eventStream } = await openStream(activeBaseUrl);
    try {
      await activeClient.session.promptAsync({
        path: { id: sessionId },
        body: {
          ...(agent ? { agent } : {}),
          parts: [{
            type: "text",
            text:
              "You have run out of time for this task. Do NOT use any more tools. " +
              "Using only the information you have already gathered, give your best direct answer " +
              "to the original question now. If parts are unverified or missing, say so briefly at the end.",
          }],
        },
      });
    } catch (err) {
      await eventStream.return(undefined);
      throw err;
    }
    return await streamAnswer({
      sessionId,
      sseClient,
      stream: eventStream,
      budget: { deadlineAt: Date.now() + SALVAGE_TIMEOUT_MS },
    });
  } catch (err) {
    console.warn(`[opencode] Best-effort salvage failed for ${sessionId}:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

export async function askOpenCode(opts: AskQuestionOpts): Promise<AskResult> {
  const {
    sessionId, question, onProgress, agent, tools, files, repo,
    customClient, customBaseUrl, abortSignal, analytics,
    budget, salvageOnTimeout,
  } = opts;

  const activeClient = customClient ?? getClient();
  const activeBaseUrl = customBaseUrl ?? baseUrl;

  const contextPrefix = turnPrefix(opts);

  const wrappedQuestion = `<user_question>\n${question}\n</user_question>`;

  const parts: Array<{ type: "text"; text: string } | { type: "file"; mime: string; url: string; filename?: string }> = [
    { type: "text", text: contextPrefix + wrappedQuestion },
  ];
  if (files && files.length > 0) {
    for (const f of files) {
      parts.push({ type: "file", mime: f.mime, url: f.dataUri, filename: f.filename });
    }
  }

  // Open the SSE subscription BEFORE promptAsync — otherwise the first events
  // (user message creation, first step-start) can fire before we're listening.
  const { sseClient, stream: eventStream } = await openStream(activeBaseUrl);

  try {
    await activeClient.session.promptAsync({
      path: { id: sessionId },
      body: {
        ...(agent ? { agent } : {}),
        parts,
      },
    });
  } catch (err) {
    await eventStream.return(undefined);
    throw err;
  }

  const stream = await streamAnswer({
    sessionId, sseClient, stream: eventStream, onProgress, abortSignal, budget,
  });
  function record(outcome: TurnOutcome, responseChars?: number, outcomeDetail?: string, recovery?: StreamResult) {
    if (!analytics) return;
    recordTurn({
      ...analytics, activity: opts.mode ?? "qa", sessionId, agent, repoName: repo?.name, toolsEnabled: tools,
      questionChars: question.length, responseChars, outcome, outcomeDetail,
      ...streamMetrics(stream, recovery),
    });
  }
  if (stream.diag.abortReceived) {
    record("aborted");
    throw new Error("Session aborted");
  }

  // Watchdog bail-out: opencode went silent (no events) or hit the hard ceiling.
  if (!stream.text && stream.diag.terminateReason) {
    console.warn("[opencode] aborted on watchdog", JSON.stringify({
      sessionId,
      reason: stream.diag.terminateReason,
      ...stream.diag,
    }));

    // Stop whatever the server is still doing for this turn — otherwise the
    // agent keeps working (and billing) after we've given up on it.
    await abortOpenCode(sessionId, activeClient);

    const wasActive = stream.diag.stepStarts > 0;

    // Hit the cap while actively working: don't discard the research — ask the
    // agent to answer with what it has. The caller flags the answer as partial.
    const recovery = wasActive && stream.diag.terminateReason === "timeout" && salvageOnTimeout
      ? await salvageBestEffortAnswer(activeClient, activeBaseUrl, sessionId, agent)
      : undefined;
    const salvaged = recovery?.text.trim();
    if (salvaged) {
      record("timeout", salvaged.length, "watchdog: timeout (salvaged best-effort answer)", recovery);
      return { text: salvaged, isQuestion: false, compacted: false, capped: true };
    }

    record(stream.diag.terminateReason === "timeout" ? "timeout" : "error",
      undefined, "watchdog: " + stream.diag.terminateReason, recovery);

    if (!wasActive) {
      // Zero step-starts: the session never began the turn. This is the wedged-
      // session signature — tell the caller to retire the thread mapping.
      return {
        text: "Sorry — the assistant backend never started on that one. I've reset this conversation; please ask again.",
        isQuestion: false,
        compacted: false,
        failed: true,
        deadSession: true,
      };
    }
    const minutes = Math.round(stream.diag.durationMs / 60_000);
    return {
      text: `Sorry — I ran out of time (${minutes} min) before finishing. Please try again, or narrow the question.`,
      isQuestion: false,
      compacted: false,
      failed: true,
    };
  }

  // No assistant text — model genuinely produced nothing.
  if (!stream.text) {
    console.warn("[opencode] empty answer", JSON.stringify({ sessionId, ...stream.diag }));
    record("empty");
    return { text: "I wasn't able to generate a response. Please try again.", isQuestion: false, compacted: false, failed: true };
  }

  record("success", stream.text.length);

  const trimmed = stream.text.trim();
  const isQuestion = trimmed.endsWith("?");
  return { text: stream.text, isQuestion, compacted: stream.compacted };
}
