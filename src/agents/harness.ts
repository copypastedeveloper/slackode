import { historyPath } from "./history.js";
import { prepareCodingDraft } from "./coding-drafts.js";
import { turnPrefix } from "../context-prefix.js";
import { TURN_HARD_CAP_MS } from "../constants.js";
import { getDb } from "../db/index.js";
import { acknowledgeTurn, recordTurn, type TurnOutcome } from "../db/turns.js";
import type { AskQuestionOpts, AskResult } from "./client.js";
import { accessFor, connectTools } from "./mcp.js";
import { MIGRATION_NOTICE, bindingFor, markCommitted, reserveHistory } from "./runtime.js";
import { harnessModel } from "./provider.js";
import { closeIdleWorkers, runPython, type WorkerUsage } from "./python.js";
import { turnInstructions } from "./guidance.js";
import { resolveWorkspace, workspaceTools } from "./workspace.js";
import { acknowledgeToolWrites, toolHolds, UnconfirmedWrite } from "./tool-writes.js";
import { CodingCommandError, drainCodingCommands, reconcileCodingCommand } from "./coding-sandbox.js";

const running = new Map<string, AbortController>();

export function isHarnessRunning(sessionId: string): boolean {
  return running.has(sessionId);
}

// Each worker reports cumulative usage. Only a separate recovery run is additive.
function withRecovery(first: WorkerUsage | undefined, recovery?: WorkerUsage | null) {
  if (!first || !recovery) return first ?? recovery ?? undefined;
  return {
    stepCount: first.stepCount + recovery.stepCount,
    inputTokens: first.inputTokens + recovery.inputTokens,
    outputTokens: first.outputTokens + recovery.outputTokens,
    reasoningTokens: first.reasoningTokens + recovery.reasoningTokens,
    cacheReadTokens: first.cacheReadTokens + recovery.cacheReadTokens,
    cacheWriteTokens: first.cacheWriteTokens + recovery.cacheWriteTokens,
    cacheWrite1hTokens: first.cacheWrite1hTokens != null && recovery.cacheWrite1hTokens != null
      ? first.cacheWrite1hTokens + recovery.cacheWrite1hTokens : undefined,
    costUsd: first.costUsd != null && recovery.costUsd != null ? first.costUsd + recovery.costUsd :
      first.costUsd ?? recovery.costUsd,
    incompleteUsage: first.incompleteUsage || recovery.incompleteUsage || first.costUsd == null || recovery.costUsd == null,
  };
}

export async function stopHarness(): Promise<void> {
  for (const controller of running.values()) controller.abort();
  await drainCodingCommands();
  await closeIdleWorkers();
}

function failure(text: string): AskResult {
  return { text, isQuestion: false, compacted: false, failed: true };
}

export async function askHarness(opts: AskQuestionOpts): Promise<AskResult> {
  const { sessionId, question, analytics } = opts;
  const binding = bindingFor(sessionId);
  const mode = opts.mode ?? binding.purpose;
  if (mode === "coding" || (mode !== "shorten" && mode !== binding.purpose &&
      !(binding.purpose === "coding" && ["planning", "code", "description"].includes(mode)))) {
    throw new Error("Invalid Harness session mode");
  }
  if (running.has(sessionId)) throw new Error("Harness session is already running");
  const workspace = resolveWorkspace(opts, binding, mode);
  if (!workspace) return failure("The selected agent profile is unavailable. Check the repository agent configuration.");
  const { repo, profile, codingTurn, checkCodingSession } = workspace;
  const access = accessFor(binding, opts, mode, profile);
  const started = Date.now();
  const controller = new AbortController();
  const stop = AbortSignal.any([controller.signal, ...(opts.abortSignal ? [opts.abortSignal] : [])]);
  const deadline = new AbortController();
  const signal = AbortSignal.any([stop, deadline.signal]);
  const budget = opts.budget ?? { deadlineAt: started + TURN_HARD_CAP_MS };
  const watchdog = setInterval(() => {
    if (Date.now() >= budget.deadlineAt) deadline.abort();
  }, 100);
  running.set(sessionId, controller);
  let tools: Awaited<ReturnType<typeof connectTools>> | undefined;
  let activeServers: string[] = [];
  let modelKey: string | undefined;
  let cachePolicy: string | undefined;
  let usage: WorkerUsage | undefined;
  let outcomeDetail: string | undefined;
  const toolCounts = new Map<string, number>();
  const skills = new Set<string>();
  let partial = "";
  let evidence = "";
  let finalStepStarted = false;
  let salvageInput: object | undefined;
  let reservation = binding;
  let recorded: ReturnType<typeof recordTurn>;
  let outcome: TurnOutcome = "error";
  let compacted = false;
  let responseChars = 0;
  const logUsage = (status: TurnOutcome) => {
    if (!analytics || recorded !== undefined) return;
    recorded = recordTurn({
      ...analytics, activity: mode, sessionId, modelKey, cachePolicy, agent: opts.agent ?? mode, repoName: repo?.name,
      toolsEnabled: activeServers, toolsUsed: Array.from(toolCounts, ([name, calls]) => ({ name, calls })),
      skillsUsed: [...skills], durationMs: Date.now() - started, questionChars: question.length,
      outcome: status, outcomeDetail, responseChars, compacted, ...usage,
    });
  };
  function nextHistory() {
    const history = reserveHistory(sessionId, reservation);
    reservation = { ...binding, other_history_id: history.target };
    return history;
  }
  function interruptedWrite(receipt: string) {
    outcome = "interrupted";
    outcomeDetail = "unconfirmed_tool_write";
    return failure("I couldn't verify the final outcome of this change. I stopped without retrying. " +
      `Ask an admin to check the service and review receipt ${receipt} with \`tool pending\`.`);
  }
  function pendingReceipt() {
    if (reservation === binding) return;
    return toolHolds(sessionId).find(row => row.candidate === reservation.other_history_id)?.id;
  }
  function publish(target: string, revision: string, answer: AskResult) {
    // The worker has already spent these tokens. Save usage outside the
    // transaction so a failed acknowledgement cannot erase the attempt.
    responseChars = answer.text.length;
    if (!binding.committed && binding.purpose === "qa" &&
        getDb().prepare("SELECT 1 FROM archived_sessions WHERE replacement_id=?").get(sessionId)) {
      answer = { ...answer, text: MIGRATION_NOTICE + answer.text };
    }
    compacted = !!answer.compacted;
    logUsage("interrupted");
    if (codingTurn) checkCodingSession();
    let saveDraft: (() => void) | undefined;
    if (binding.purpose === "coding") {
      try {
        saveDraft = prepareCodingDraft(binding.thread, sessionId, target, revision);
      } catch {
        throw new Error("Could not save this coding turn. Inspect the draft and its recovery settings before continuing.");
      }
    }
    getDb().transaction(() => {
      markCommitted(sessionId, binding, target, revision);
      acknowledgeToolWrites({ sessionId, candidate: target },
        tools?.notices.filter(n => n.applied).map(n => n.id) ?? []);
      saveDraft?.();
      opts.onCommit?.(answer);
      if (recorded !== undefined) acknowledgeTurn(recorded, sessionId, answer.capped ? "timeout" : "success");
    })();
    outcome = answer.capped ? "timeout" : "success";
    return answer;
  }
  try {
    if (codingTurn) {
      await reconcileCodingCommand(binding.thread);
      checkCodingSession();
    }
    const { modelKey: selectedModel, ...model } = harnessModel(mode, profile);
    modelKey = selectedModel;
    cachePolicy = model.cachePolicy;
    const hasTools = !["description", "shorten", "context"].includes(mode);
    if (hasTools) tools = await connectTools(access, signal, sessionId);
    const { call, includeReferences, settings } = workspaceTools(workspace, tools, signal);
    const available = new Set(settings.mcp.flatMap(c => c.tools.map(t => t.name)));
    activeServers = access.tools.filter(server => settings.mcp.some(c => c.server === server));
    const prefix = turnPrefix({ ...opts, mode, repo }, { methods: available, tools: activeServers });
    const request = {
      ...model, mode, ...settings, steps: profile?.steps,
      instructions: turnInstructions(mode, available, settings.root ? repo : undefined, profile, includeReferences),
      compactAt: Number(process.env.HARNESS_COMPACT_TOKENS) || 100_000,
      session: sessionId, scope: JSON.stringify([binding.purpose, binding.scope, binding.legacy_thread ?? binding.thread]),
      database: historyPath(),
      committed: !!binding.committed, revision: binding.revision,
      prompt: [
        ...(tools?.notices ?? []).map(n => n.applied
          ? `An administrator verified that a prior change via ${n.name} was applied. Do not repeat it.`
          : `An earlier call to ${n.name} needs verification (receipt ${n.id}). Do not retry it or assume success.`),
        `${prefix}<user_question>\n${question}\n</user_question>`,
      ].join("\n"),
      files: opts.files ?? [],
      collectEvidence: !!opts.salvageOnTimeout,
      history: nextHistory(),
    };
    if (opts.salvageOnTimeout && mode === "qa") {
      salvageInput = { ...request, root: undefined, otherRepos: undefined, tools: [], mcp: [], collectEvidence: false };
    }
    const result = await runPython(request, signal, event => {
      usage = event.usage ?? usage;
      if (event.finalStep) finalStepStarted = true;
      if (event.evidence) evidence = (evidence + "\n" + event.evidence).slice(-32_000);
      if (event.skill) skills.add(event.skill);
      if (event.tool) {
        toolCounts.set(event.tool, (toolCounts.get(event.tool) ?? 0) + 1);
        opts.onProgress?.(`_Using: ${event.tool}..._`);
      }
      if (event.text || event.delta) {
        partial = event.text ?? partial + event.delta;
        opts.onProgress?.(partial);
      }
    }, (name, args) => call(name, args, request.history.target));
    usage = result.usage ?? usage;
    signal.throwIfAborted();
    if (result.error === "missing_history") {
      return failure("The saved conversation is unavailable. I kept its session intact. Please retry after storage recovers.");
    }
    if (result.error === "stale_history") {
      return failure("The stored conversation differs from the last acknowledged turn. I kept the session intact for recovery.");
    }
    if (result.error || !result.answer || !result.revision) {
      outcome = result.error === "empty" ? "empty" : "provider_error";
      outcomeDetail = result.reason;
      console.warn("[harness] Turn failed", result.error, result.reason, result.status);
      const receipt = pendingReceipt();
      if (receipt) return interruptedWrite(receipt);
      if (result.reason === "StepLimitReached") {
        outcome = "error";
        return failure("I reached the model step limit before I could finish. I skipped the final tool request. " +
          "Ask me to continue with a narrower task.");
      }
      return failure("I couldn't finish this turn. Please retry or check the configured model and tools.");
    }
    return publish(request.history.target, result.revision, {
      text: result.answer, isQuestion: result.answer.trim().endsWith("?"), compacted: !!result.compacted,
    });
  } catch (error) {
    if (stop.aborted) {
      outcome = "aborted";
      throw new Error("Session aborted");
    }
    // Never salvage an interrupted write as a successful answer on another
    // history candidate, even if the model streamed a partial confirmation.
    const receipt = error instanceof UnconfirmedWrite ? error.receipt : pendingReceipt();
    if (receipt) return interruptedWrite(receipt);
    if (error instanceof CodingCommandError) return failure(error.message);
    if (!deadline.signal.aborted) throw error;
    outcome = "timeout";
    // The deadline cancels tool calls and the worker. Stop still cancels this last,
    // tool-free request. Don't rerun the original tools or replay their side effects.
    if (salvageInput && ((!finalStepStarted && evidence) || partial.trim())) {
      const recovery = AbortSignal.any([stop, AbortSignal.timeout(120_000)]);
      let history = nextHistory();
      let recoveryUsage: WorkerUsage | undefined;
      const noTools = async () => { throw new Error("No tools during recovery"); };
      // The last allowed request may have streamed text before timing out.
      // In that case persist the fragment without spending another step.
      let result = finalStepStarted ? undefined : await runPython({
        ...salvageInput,
        history, steps: 1,
        research: JSON.stringify({ evidence, partial: partial.slice(-8000) }),
      }, recovery, event => { recoveryUsage = event.usage ?? recoveryUsage; }, noTools).catch(() => undefined);
      usage = withRecovery(usage, result?.usage ?? recoveryUsage);
      if (!stop.aborted && !result?.answer && partial.trim() &&
          result?.error !== "missing_history" && result?.error !== "stale_history") {
        // The provider couldn't finish the answer. Save the actual streamed
        // fragment before returning it, without starting a third model run.
        if (!finalStepStarted) history = nextHistory();
        result = await runPython({
          ...salvageInput, history, partialAnswer: partial,
        }, AbortSignal.any([stop, AbortSignal.timeout(15_000)]), () => {}, noTools).catch(() => undefined);
      }
      if (stop.aborted) {
        outcome = "aborted";
        throw new Error("Session aborted");
      }
      if (result?.answer && result.revision) {
        return publish(history.target, result.revision, {
          text: result.answer, isQuestion: false, compacted: !!result.compacted, capped: true,
        });
      }
    }
    return failure("I ran out of time before finishing this turn. Please try a narrower question.");
  } finally {
    clearInterval(watchdog);
    await tools?.close();
    running.delete(sessionId);
    logUsage(outcome);
  }
}
