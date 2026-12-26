import type { OpencodeClient } from "@opencode-ai/sdk";
import type { ConvertedFile } from "../attachments.js";
import type { RepoInfo } from "../context-prefix.js";
import type { ConversationContext } from "../conversation-context.js";
import { abortSessionServerSide as abortOpenCode, askQuestion as askOpenCode, createSession } from "../opencode.js";
import { abortHarness, askHarness } from "./harness.js";
import { isHarness, newHarnessSession, runtimeFor } from "./runtime.js";

export type Mode = "qa" | "planning" | "code" | "shorten" | "job" | "context" | "enrich" | "description";

export type ProgressCallback = (status: string) => void;

export interface AskResult {
  text: string;
  isQuestion: boolean;
  compacted: boolean;
  /** True when the session produced no real answer (watchdog bail-out or empty response) and `text` is a canned apology. */
  failed?: boolean;
  /** True when the turn hit its time cap and `text` is a best-effort answer assembled from partial research. */
  capped?: boolean;
  /**
   * True when the session never started the turn (zero step-starts) — the
   * session is likely wedged; the caller should retire its thread mapping so
   * the next question gets a fresh session.
   */
  deadSession?: boolean;
}

export interface AskQuestionOpts {
  /** Synchronous delivery staging. Must not perform network I/O. */
  onCommit?: (answer: AskResult) => void;
  mode?: Mode;
  scratchDir?: string;
  sessionId: string;
  question: string;
  ctx?: ConversationContext;
  onProgress?: ProgressCallback;
  isNewSession?: boolean;
  agent?: string;
  tools?: string[];
  files?: ConvertedFile[];
  repo?: RepoInfo;
  customClient?: OpencodeClient;
  customBaseUrl?: string;
  abortSignal?: AbortSignal;
  /** Mutable turn deadline (see StreamAnswerOpts.budget). Defaults to 10 minutes. */
  budget?: { deadlineAt: number };
  /**
   * When the turn hits its deadline mid-work, ask the agent to answer with what
   * it has gathered instead of discarding everything. Interactive Q&A wants
   * this; unattended jobs must not post partial data, so it defaults to false.
   */
  salvageOnTimeout?: boolean;
  /** Analytics context — when supplied, the turn is recorded to the `turns` table. */
  analytics?: {
    userId: string;
    channelId: string;
    channelName?: string;
    threadKey?: string;
  };
}

/** Route by the session that owns the history, even after a rollout changes. */
export function askQuestion(opts: AskQuestionOpts): Promise<AskResult> {
  return isHarness(opts.sessionId) ? askHarness(opts) : askOpenCode(opts);
}

export async function abortSessionServerSide(sessionId: string): Promise<void> {
  if (isHarness(sessionId)) abortHarness(sessionId);
  else await abortOpenCode(sessionId);
}

/**
 * Shorten a Q&A answer once. Slack can still deliver the original as plain
 * text if the model fails. Coding plans never go through this rewrite.
 */
export async function askForShorterResponse(
  opts: Pick<AskQuestionOpts, "sessionId" | "onCommit" | "analytics">,
): Promise<string | undefined> {
  try {
    const result = await askQuestion({
      ...opts,
      mode: "shorten",
      question: "Restate your previous answer in under 3000 characters for Slack. " +
        "Preserve the direct answer, key evidence, citations and important caveats. Use no tools.",
      isNewSession: false,
    });
    if (!result.failed && result.text.trim()) return result.text.trim();
  } catch {
    console.warn("[shorten] Could not shorten the reply. Sending the original as plain text.");
  }
}

/**
 * Use a separate read-only MCP session to look up
 * external context (Linear tickets, Sentry issues, URLs) referenced
 * in a coding task description. Returns the description with any
 * fetched context prepended.
 */
export async function enrichContextForCoding(
  description: string, channel = "", origin?: { userId: string; threadKey: string },
): Promise<string> {
  const hasReference = /[A-Z]+-\d+|linear|sentry|jira|github\.com\/.*\/(issues|pull)|https?:\/\//i.test(description);
  if (!hasReference) return description;

  console.log("[enrich] Enriching context for coding session...");
  const start = Date.now();

  const ENRICH_TIMEOUT_MS = 30_000;

  const enrichment = (async () => {
    const sessionId = runtimeFor(channel) === "harness"
      ? newHarnessSession("enrich", channel, origin?.threadKey ?? "enrichment")
      : await createSession("context-enrichment");
    const result = await askQuestion({
      sessionId,
      question:
        "Look up the referenced tickets, issues, or URLs below using your tools. " +
        "Return the raw details (title, description, acceptance criteria, error info). " +
        "Do NOT analyze, summarize, or suggest solutions. Just fetch and return the data.\n\n" +
        description,
      isNewSession: true,
      agent: "enrich",
      mode: "enrich",
      analytics: { channelId: channel, userId: origin?.userId ?? "system", threadKey: origin?.threadKey },
      abortSignal: AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    });
    return result.failed ? "" : result.text.trim();
  })();

  let timer: NodeJS.Timeout;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[enrich] Timed out after ${ENRICH_TIMEOUT_MS / 1000}s, proceeding without enrichment`);
      resolve("");
    }, ENRICH_TIMEOUT_MS);
  });

  try {
    const enrichedText = await Promise.race([enrichment, timeout]);
    if (enrichedText) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      console.log(`[enrich] Context enriched successfully (${elapsed}s)`);
      return `<enriched_context>\n${enrichedText}\n</enriched_context>\n\n${description}`;
    }
  } catch (err) {
    console.warn("[enrich] Failed to enrich context:", err);
  } finally {
    clearTimeout(timer!);
  }

  return description;
}
