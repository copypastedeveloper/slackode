import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { workerEnv } from "./provider.js";
import { UnconfirmedWrite } from "./tool-writes.js";
import { CodingCommandError } from "./coding-sandbox.js";

const worker = fileURLToPath(new URL("../../harness/worker.py", import.meta.url));
const localPython = fileURLToPath(new URL("../../.local/harness-venv/bin/python", import.meta.url));

export interface WorkerUsage {
  stepCount: number; inputTokens: number; outputTokens: number; reasoningTokens: number;
  cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number | null;
  incompleteUsage: boolean;
  cacheWrite1hTokens?: number | null;
}

interface Event {
  runId: string;
  error?: string;
  reason?: string;
  status?: number;
  answer?: string;
  revision?: string;
  compacted?: boolean;
  finalStep?: boolean;
  usage?: WorkerUsage | null;
  text?: string;
  delta?: string;
  tool?: string;
  evidence?: string;
  skill?: string;
  call?: string;
  args?: Record<string, unknown>;
}

/** Lease the process exclusively for one turn. Stop can kill a blocked provider
 * without interrupting another thread. Only a successful final event permits reuse. */
function launch(python: string, env: NodeJS.ProcessEnv) {
  const child = spawn(python, ["-I", "-u", worker], { env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  // SDK diagnostics can include request bodies and authorization headers.
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let failure: Error | undefined;
  const fail = (err: Error) => { failure = err; child.kill("SIGKILL"); };
  child.on("error", fail);
  child.stdin.on("error", fail);
  const state = {
    python, env, lines, child, closed, turns: 0,
    get failure() { return failure; },
    kill() { child.kill("SIGKILL"); },
  };
  child.once("close", () => retire(state));
  return state;
}

type Worker = ReturnType<typeof launch>;
const idle = new Map<Worker, NodeJS.Timeout>();

function retire(state: Worker) {
  clearTimeout(idle.get(state));
  idle.delete(state);
}

function acquire() {
  const python = process.env.HARNESS_PYTHON || localPython;
  const env = workerEnv();
  for (const state of idle.keys()) {
    retire(state);
    if (state.python === python && isDeepStrictEqual(state.env, env) &&
        state.child.exitCode === null && !state.child.killed && !state.failure) return state;
    state.kill();
  }
  return launch(python, env);
}

export async function closeIdleWorkers() {
  await Promise.all([...idle.keys()].map(state => {
    retire(state);
    state.kill();
    return state.closed;
  }));
}

export async function runPython(
  input: object, signal: AbortSignal, onEvent: (event: Event) => void,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<Event> {
  signal.throwIfAborted();
  const state = acquire();
  const runId = randomUUID();
  let reusable = false;
  signal.addEventListener("abort", state.kill, { once: true });
  const send = (message: object) => state.child.stdin.write(JSON.stringify({ ...message, runId }) + "\n");
  try {
    send(input);
    while (true) {
      const { value, done } = await state.lines.next();
      signal.throwIfAborted();
      if (done) throw state.failure ?? new Error("Harness worker exited without a result");
      const event = JSON.parse(value) as Event;
      if (event.runId !== runId) throw new Error("Unexpected Harness worker response");
      if (event.error || event.answer !== undefined) {
        reusable = !event.error;
        return event;
      }
      if (event.call) {
        let reply;
        try {
          reply = { result: await call(event.call, event.args ?? {}) };
        } catch (error) {
          if (error instanceof UnconfirmedWrite || error instanceof CodingCommandError) throw error;
          reply = { error: "Tool unavailable or outside the permitted scope." };
        }
        signal.throwIfAborted();
        send(reply);
      } else {
        onEvent(event);
      }
    }
  } finally {
    signal.removeEventListener("abort", state.kill);
    const maxIdle = Number(process.env.HARNESS_IDLE_WORKERS ?? 2);
    if (reusable && !signal.aborted && !state.failure && ++state.turns < 100 && idle.size < maxIdle) {
      const timer = setTimeout(() => { retire(state); state.kill(); }, 60_000);
      idle.set(state, timer);
    } else {
      state.kill();
      await state.closed;
    }
  }
}
