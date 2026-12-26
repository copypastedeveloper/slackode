import type { OpencodeClient } from "@opencode-ai/sdk";
import type { ConvertedFile } from "../attachments.js";
import type { RepoInfo } from "../context-prefix.js";
import type { ConversationContext } from "../conversation-context.js";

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
