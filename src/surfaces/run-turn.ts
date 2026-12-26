/** The turn runner wired to the selected runtime, session store and run registry. */
import { TURN_HARD_CAP_MS } from "../constants.js";
import { askQuestion, abortSessionServerSide } from "../agents/client.js";
import { isRestarting, waitForRestart } from "../opencode-server.js";
import { registerRun, getRun, removeRun } from "../run-registry.js";
import {
  getOrCreateSession, deleteSessionMapping, isSessionCompacted, setSessionCompacted,
} from "../sessions.js";
import { createTurnRunner } from "../turn-runner.js";
import { resolveScopeConfig } from "../scope-config.js";
import { usesHarness } from "../agents/runtime.js";

export function turnRestarting(thread: string, scope: string): boolean {
  return isRestarting() && !usesHarness(thread, scope);
}

export const { runTurn, stopThread } = createTurnRunner({
  ask: askQuestion,
  abortServerSide: abortSessionServerSide,
  isRestarting: turnRestarting,
  waitForRestart,
  sessions: {
    getOrCreate: getOrCreateSession,
    remove: deleteSessionMapping,
    isCompacted: isSessionCompacted,
    setCompacted: setSessionCompacted,
  },
  runs: { register: registerRun, get: getRun, remove: removeRun },
  resolveScope: resolveScopeConfig,
  turnCapMs: TURN_HARD_CAP_MS,
});
