import { createOpencodeClient, type Event, type OpencodeClient } from "@opencode-ai/sdk";
import type { ProgressCallback } from "./agents/client.js";

/**
 * Auto-allow a permission prompt so the session doesn't hang.
 * Shared by Q&A, context-gen, and coding session SSE loops.
 */
async function autoAllowPermission(
  sseClient: OpencodeClient,
  sessionId: string,
  perm: { id: string; type?: string; pattern?: unknown; title?: string },
): Promise<void> {
  console.warn(
    `[opencode] Permission prompt blocked session ${sessionId}: ` +
    `type=${perm.type} pattern=${JSON.stringify(perm.pattern)}${perm.title ? ` title="${perm.title}"` : ""} — auto-allowing`,
  );
  try {
    await sseClient.postSessionIdPermissionsPermissionId({
      path: { id: sessionId, permissionID: perm.id },
      body: { response: "once" },
    });
  } catch (err) {
    console.error(`[opencode] Failed to auto-allow permission ${perm.id}:`, err);
  }
}

/**
 * Open a fresh SSE subscription against an OpenCode server. Returned to the caller
 * so they can subscribe BEFORE calling promptAsync — otherwise the first events
 * (message.updated role=user, first step-start) can fire before the subscription
 * lands and get dropped.
 *
 * Callers must end the stream with `stream.return()` (a `break` out of
 * `for await` does this). The SDK's own return() only releases its reader lock
 * and leaves the HTTP response open, so every finished turn leaked a
 * connection to opencode that nobody read again. Its receive buffer filled
 * with events until the host ran out of TCP memory (2026-09-30: 692
 * connections, ~760MB). The returned stream aborts the request first, which
 * closes the connection.
 */
export async function openStream(baseUrl: string): Promise<{
  sseClient: OpencodeClient;
  stream: AsyncIterableIterator<Event> & { return: (value?: unknown) => Promise<IteratorResult<Event>> };
}> {
  const sseClient = createOpencodeClient({ baseUrl });
  const controller = new AbortController();
  const subscription = await sseClient.event.subscribe({ signal: controller.signal });
  const inner = subscription.stream as AsyncGenerator<Event>;
  const stream = {
    next: () => inner.next(),
    return: (value?: unknown) => {
      controller.abort();
      return inner.return(value as Event);
    },
    [Symbol.asyncIterator]() { return this; },
  };
  return { sseClient, stream };
}

export interface StreamAnswerOpts {
  /** OpenCode session ID to listen for. */
  sessionId: string;
  /** Pre-opened SSE client + event iterator from openStream(). */
  sseClient: OpencodeClient;
  stream: AsyncIterableIterator<Event> & { return: (value?: unknown) => Promise<IteratorResult<Event>> };
  /** Optional progress callback fired as text/tool updates arrive. */
  onProgress?: ProgressCallback;
  /** Abort stops streaming and returns the measurements observed before cancellation. */
  abortSignal?: AbortSignal;
  /**
   * Optional mutable deadline. When Date.now() passes budget.deadlineAt the turn
   * terminates with reason "timeout". The caller may push deadlineAt later while
   * the turn runs (the "keep waiting" button). Defaults to start + 10 minutes.
   */
  budget?: { deadlineAt: number };
  /** File-producing jobs wait for session.idle even after a stop or compaction.
   * Their existing hard deadline also covers long tool calls. */
  waitForIdle?: boolean;
}

/** Snapshot of everything the streaming loop observed, used by analytics + the empty-answer debug log. */
export interface StreamDiag {
  durationMs: number;
  partCounts: Record<string, number>;
  stepStarts: number;
  pricedSteps: number;
  stepFinishReasons: string[];
  toolsRunning: number;
  toolsCompleted: number;
  toolsErrored: number;
  compactions: number;
  textPartsAcceptedForActiveMessage: number;
  textPartsRejectedNoActiveMessage: number;
  textPartsRejectedMessageIdMismatch: number;
  sessionIdleReceived: boolean;
  sessionError: boolean;
  timeoutFired: boolean;
  terminateReason: "" | "timeout" | "idle";
  abortReceived: boolean;
  lastAssistantMessageId: string | null;
  answerCaptured: boolean;
  skipNextStop: boolean;
  /** Ms from stream open to the first step-start (queueing + first model request latency). */
  firstStepMs: number | null;
  /** Wall time of each step, step-start to step-finish. Includes tool execution inside the step. */
  stepDurationsMs: number[];
  /** Per-call tool timings, from OpenCode's own tool state timestamps. */
  toolTimings: ToolTiming[];
}

/** Summed token counts + cost across all step-finish events in this turn. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface StreamResult {
  /** Only attribute a turn to one model if the assistant events agree. */
  modelKey?: string;
  /** Assistant text accepted from the stream. Empty string if the model produced nothing. */
  text: string;
  /** True if a compaction event was observed during this stream. */
  compacted: boolean;
  /** Diagnostic counters — emitted by askQuestion when it falls through to the empty-answer branch. */
  diag: StreamDiag;
  /** Tools the agent actually invoked, with call counts. */
  toolsUsed: Array<{ name: string; calls: number }>;
  /** Skills the agent activated (extracted best-effort from `skill` tool inputs). */
  skillsUsed: string[];
  /** Summed usage across step-finish events. Zero on providers/versions that don't report it. */
  usage: UsageTotals;
}

/** A timeout recovery is a second request within the same recorded turn. */
export function streamMetrics(first: StreamResult, recovery?: StreamResult) {
  const usage = { ...first.usage };
  const calls = new Map(first.toolsUsed.map(tool => [tool.name, tool.calls]));
  if (recovery) {
    for (const key of Object.keys(usage) as (keyof UsageTotals)[]) usage[key] += recovery.usage[key];
    for (const tool of recovery.toolsUsed) calls.set(tool.name, (calls.get(tool.name) ?? 0) + tool.calls);
  }
  const partial = ({ diag }: StreamResult) => diag.pricedSteps < Math.max(diag.stepStarts, diag.stepFinishReasons.length);
  return {
    ...usage,
    incompleteUsage: partial(first) || !!recovery && partial(recovery),
    modelKey: !recovery || first.modelKey === recovery.modelKey ? first.modelKey : undefined,
    toolsUsed: Array.from(calls, ([name, count]) => ({ name, calls: count })),
    skillsUsed: [...new Set([...first.skillsUsed, ...recovery?.skillsUsed ?? []])],
    stepCount: first.diag.stepStarts + (recovery?.diag.stepStarts ?? 0),
    durationMs: first.diag.durationMs + (recovery?.diag.durationMs ?? 0),
    compacted: first.compacted || !!recovery?.compacted,
  };
}

/**
 * The SDK's ToolState union discriminates on `status`; `type` is kept as a
 * fallback in case an older server build sends that instead.
 */
function getToolStateType(part: { state?: unknown }): string | undefined {
  if (!part.state || typeof part.state !== "object") return undefined;
  const s = part.state as { status?: string; type?: string };
  return s.status ?? s.type;
}

function getToolTime(part: { state?: unknown }): { start?: number; end?: number } {
  return (part.state as { time?: { start?: number; end?: number } } | undefined)?.time ?? {};
}

export interface ToolTiming { tool: string; ms: number; status: string; start: number; end: number }

/** Total wall time covered by a set of possibly-overlapping intervals (parallel tool calls). */
function unionMs(intervals: Array<{ start: number; end: number }>): number {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  let total = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const { start, end } of sorted) {
    if (start > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    } else if (end > curEnd) {
      curEnd = end;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/**
 * One grep-able line per turn splitting wall time into model vs tool time.
 * Model time = step time minus the union of tool intervals (tools run inside steps,
 * possibly in parallel). Example:
 *   [timing] ses_x total=41.2s first_step=2.3s steps=6 model=28.4s tools=11.9s/9 slowest=[linear_search 6.1s, grep 2.0s, read 1.1s]
 */
export function logTiming(sessionId: string, diag: StreamDiag): void {
  const stepMs = diag.stepDurationsMs.reduce((a, b) => a + b, 0);
  const toolMs = unionMs(diag.toolTimings);
  const modelMs = Math.max(0, stepMs - toolMs);
  const slowest = [...diag.toolTimings]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5)
    .map((t) => `${t.tool}${t.status === "error" ? "!" : ""} ${secs(t.ms)}`)
    .join(", ");
  console.log(
    `[timing] ${sessionId} total=${secs(diag.durationMs)}` +
    ` first_step=${diag.firstStepMs === null ? "-" : secs(diag.firstStepMs)}` +
    ` steps=${diag.stepDurationsMs.length} model=${secs(modelMs)}` +
    ` tools=${secs(toolMs)}/${diag.toolTimings.length}` +
    (slowest ? ` slowest=[${slowest}]` : "") +
    (diag.stepDurationsMs.length ? ` per_step=[${diag.stepDurationsMs.map(secs).join(" ")}]` : ""),
  );
}

/**
 * Best-effort extraction of the skill name from a `skill` tool part's input.
 * The opencode SDK's `Part` discriminated union doesn't expose a typed shape for
 * tool inputs; cast tightly and tolerate misses (just return undefined).
 */
function extractSkillName(part: unknown): string | undefined {
  const input = (part as { state?: { input?: { name?: string; skill?: string } } }).state?.input;
  return input?.name ?? input?.skill;
}

/**
 * Run the SSE streaming loop against an OpenCode session.
 *
 * Owns:
 * - Subscribing to events on a fresh client (so promptAsync errors don't poison this subscription).
 * - Filtering parts to this session ID.
 * - Distinguishing the user's echoed prompt (rejected) from assistant text (accepted) via
 *   message.updated `role` events plus a first-text-part fallback.
 * - A hard 10-minute exchange ceiling AND a 90-second idle watchdog that actively closes the
 *   stream — a true hang produces zero events, so the `for await` would otherwise block forever
 *   on `stream.next()` and never re-check `done`.
 * - Tracking tools and skills the agent invoked for downstream analytics.
 *
 * Returns even on abort/watchdog/idle so askQuestion can record the observed usage.
 */
export async function streamAnswer(opts: StreamAnswerOpts): Promise<StreamResult> {
  const { sessionId, sseClient, stream, onProgress, abortSignal } = opts;

  let latestText = "";
  const activeTools: Map<string, string> = new Map();
  const toolCallCounts: Map<string, number> = new Map();
  const countedCalls = new Set<string>();
  const countedSteps = new Set<string>();
  const models = new Set<string>();
  const skillsActivated: Set<string> = new Set();
  const usage: UsageTotals = {
    inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
  };
  let done = false;
  let answerCaptured = false;
  let compacted = false;
  let skipNextStop = false;
  let assistantMessageId: string | undefined;
  let userMessageId: string | undefined;

  const streamStartMs = Date.now();
  const diag: StreamDiag = {
    durationMs: 0,
    partCounts: {},
    stepStarts: 0,
    pricedSteps: 0,
    stepFinishReasons: [],
    toolsRunning: 0,
    toolsCompleted: 0,
    toolsErrored: 0,
    compactions: 0,
    textPartsAcceptedForActiveMessage: 0,
    textPartsRejectedNoActiveMessage: 0,
    textPartsRejectedMessageIdMismatch: 0,
    sessionIdleReceived: false,
    sessionError: false,
    timeoutFired: false,
    terminateReason: "",
    abortReceived: false,
    lastAssistantMessageId: null,
    answerCaptured: false,
    skipNextStop: false,
    firstStepMs: null,
    stepDurationsMs: [],
    toolTimings: [],
  };
  let stepStartedAt: number | undefined;
  const toolTimed = new Set<string>();
  const bumpPart = (t: string): void => { diag.partCounts[t] = (diag.partCounts[t] ?? 0) + 1; };

  const TIMEOUT_MS = 10 * 60 * 1000;
  const IDLE_MS = 90 * 1000;

  const terminate = (reason: "timeout" | "idle"): void => {
    done = true;
    diag.timeoutFired = true;
    diag.terminateReason = reason;
    try { void stream.return(undefined); } catch { /* already closed */ }
  };

  // Deadline is polled (not a one-shot timer) so the caller can extend
  // budget.deadlineAt mid-turn ("keep waiting" button).
  const budget = opts.budget ?? { deadlineAt: streamStartMs + TIMEOUT_MS };
  const deadlineTimer = setInterval(() => {
    if (Date.now() >= budget.deadlineAt) terminate("timeout");
  }, 5_000);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (opts.waitForIdle) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => terminate("idle"), IDLE_MS);
  };
  resetIdle();
  let postAnswerTimeout: ReturnType<typeof setTimeout> | undefined;

  try {
    for await (const event of stream) {
      resetIdle();
      if (done) break;
      if (abortSignal?.aborted) {
        console.log(`[opencode] Session ${sessionId} aborted — exiting SSE loop.`);
        break;
      }

      const evt = event as Event;

      if (evt.type === "message.updated") {
        const info = evt.properties.info;
        if (info?.sessionID !== sessionId) continue;
        if (info.role === "user" && info.id) userMessageId = info.id;
        else if (info.role === "assistant" && info.id) {
          assistantMessageId = info.id;
          if (info.providerID && info.modelID) models.add(info.providerID + "/" + info.modelID);
        }
      } else if (evt.type === "message.part.updated") {
        const { part } = evt.properties;
        if (part.sessionID !== sessionId) continue;
        bumpPart(part.type);

        if (answerCaptured && !opts.waitForIdle) {
          if (part.type === "compaction") {
            compacted = true;
            diag.compactions++;
            done = true;
            break;
          }
          continue;
        }

        // The server can re-emit a part as it updates. Bill each step once.
        if ((part.type === "step-start" || part.type === "step-finish") && part.id) {
          if (countedSteps.has(part.id)) continue;
          countedSteps.add(part.id);
        }
        if (part.type === "step-start") {
          assistantMessageId = (part as { messageID?: string }).messageID;
          diag.stepStarts++;
          stepStartedAt = Date.now();
          if (diag.firstStepMs === null) diag.firstStepMs = stepStartedAt - streamStartMs;
        } else if (part.type === "text") {
          const partMessageId = (part as { messageID?: string }).messageID;
          if (!userMessageId) {
            userMessageId = partMessageId;
            diag.textPartsRejectedNoActiveMessage++;
            continue;
          }
          if (partMessageId === userMessageId) {
            diag.textPartsRejectedNoActiveMessage++;
            continue;
          }
          diag.textPartsAcceptedForActiveMessage++;
          if (!assistantMessageId) assistantMessageId = partMessageId;
          latestText = part.text ?? "";
          if (onProgress && latestText) onProgress(latestText);
        } else if (part.type === "tool") {
          const stateType = getToolStateType(part);
          if ((stateType === "running" || stateType === "completed" || stateType === "error") &&
              !countedCalls.has(part.callID)) {
            countedCalls.add(part.callID);
            toolCallCounts.set(part.tool, (toolCallCounts.get(part.tool) ?? 0) + 1);
          }
          if (stateType === "running") {
            diag.toolsRunning++;
            activeTools.set(part.callID, part.tool);
            if (part.tool === "skill") {
              const skillName = extractSkillName(part);
              if (skillName) skillsActivated.add(skillName);
            }
            if (onProgress) {
              const toolNames = [...activeTools.values()].join(", ");
              onProgress(latestText
                ? `${latestText}\n\n_Using: ${toolNames}..._`
                : `_Using: ${toolNames}..._`);
            }
          } else if (stateType === "completed" || stateType === "error") {
            if (stateType === "completed") diag.toolsCompleted++;
            else diag.toolsErrored++;
            activeTools.delete(part.callID);
            // Parts re-emit on every update; record each call once.
            const { start, end } = getToolTime(part);
            if (start && end && !toolTimed.has(part.callID)) {
              toolTimed.add(part.callID);
              diag.toolTimings.push({ tool: part.tool, ms: end - start, status: stateType, start, end });
            }
          }
        } else if (part.type === "compaction") {
          console.log(`[opencode] Compaction event for session ${sessionId}`);
          compacted = true;
          diag.compactions++;
          skipNextStop = true;
          assistantMessageId = undefined;
          latestText = "";
          activeTools.clear();
        } else if (part.type === "step-finish") {
          const reason = (part as { reason?: string }).reason;
          diag.stepFinishReasons.push(reason ?? "(none)");
          if (stepStartedAt !== undefined) {
            diag.stepDurationsMs.push(Date.now() - stepStartedAt);
            stepStartedAt = undefined;
          }
          // Accumulate cost + tokens from this step. Best-effort: some providers/versions
          // omit these fields; missing values stay at 0 in the totals.
          const usagePart = part as {
            cost?: number;
            tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
          };
          if (typeof usagePart.cost === "number") {
            usage.costUsd += usagePart.cost;
            if (usagePart.cost > 0) diag.pricedSteps++;
          }
          if (usagePart.tokens) {
            usage.inputTokens += usagePart.tokens.input ?? 0;
            usage.outputTokens += usagePart.tokens.output ?? 0;
            usage.reasoningTokens += usagePart.tokens.reasoning ?? 0;
            usage.cacheReadTokens += usagePart.tokens.cache?.read ?? 0;
            usage.cacheWriteTokens += usagePart.tokens.cache?.write ?? 0;
          }
          if (reason === "stop") {
            if (skipNextStop) {
              console.log(`[opencode] Skipping post-compaction auto-continue stop for session ${sessionId}`);
              skipNextStop = false;
              assistantMessageId = undefined;
              latestText = "";
              continue;
            }
            answerCaptured = true;
            if (!opts.waitForIdle) postAnswerTimeout = setTimeout(() => { done = true; }, 30_000);
          } else if (reason === "tool-calls" && skipNextStop) {
            skipNextStop = false;
          }
        }
      } else if (evt.type === "permission.updated") {
        const perm = evt.properties;
        if (perm.sessionID === sessionId) {
          await autoAllowPermission(sseClient, sessionId, perm);
        }
      } else if (evt.type === "session.error" && evt.properties.sessionID === sessionId) {
        diag.sessionError = true;
      } else if (evt.type === "session.idle") {
        if (evt.properties.sessionID === sessionId) {
          diag.sessionIdleReceived = true;
          done = true;
          break;
        }
      }
    }
  } finally {
    clearInterval(deadlineTimer);
    clearTimeout(idleTimer);
    if (postAnswerTimeout) clearTimeout(postAnswerTimeout);
    stream.return(undefined);
  }

  diag.durationMs = Date.now() - streamStartMs;
  diag.lastAssistantMessageId = assistantMessageId ?? null;
  diag.answerCaptured = answerCaptured;
  diag.skipNextStop = skipNextStop;

  if (abortSignal?.aborted) diag.abortReceived = true;
  logTiming(sessionId, diag);

  const toolsUsed = [...toolCallCounts.entries()]
    .map(([name, calls]) => ({ name, calls }))
    .sort((a, b) => b.calls - a.calls);

  return {
    modelKey: models.size === 1 ? models.values().next().value : undefined,
    text: latestText,
    compacted,
    diag,
    toolsUsed,
    skillsUsed: [...skillsActivated],
    usage,
  };
}
