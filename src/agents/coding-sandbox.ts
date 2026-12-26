/** A local bot may restart before its Docker command exits. Track ownership
 * independently of the worktree and never start an unrecorded container. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getDb } from "../db/index.js";

export interface CodingCommand {
  thread: string;
  sessionId: string;
  candidate: string;
  phase: "planning" | "active";
}

interface Claim {
  thread_key: string;
  daemon: string;
  token: string;
  container_id: string | null;
}

/** Safe messages for the owner. Raw Docker diagnostics can contain the script. */
export class CodingCommandError extends Error {}

export class CodingCommandPending extends CodingCommandError {
  constructor() {
    super("The previous coding command may still be running. Wait for it to finish and check the original Docker daemon.");
  }
}

const active = new Map<string, Promise<unknown>>();
const execute = promisify(execFile);
const label = "slackode.coding-command";
const fullId = /^[a-f0-9]{64}$/;

async function docker(env: NodeJS.ProcessEnv, args: string[]) {
  // Docker errors include the entire command line. Never forward them to logs or chat.
  try {
    return (await execute("docker", args, { env, timeout: 5000, encoding: "utf8", killSignal: "SIGKILL" })).stdout.trim();
  } catch {
    throw new CodingCommandPending();
  }
}

async function daemonId(env: NodeJS.ProcessEnv) {
  const id = await docker(env, ["info", "--format", "{{.ID}}"]);
  if (!id || id === "<no value>") throw new CodingCommandPending();
  return id;
}

let nextContext = 0;

/** Choose before submitting work. A failed probe can try another context, a
 * submitted command never moves. Recovery must match the saved engine ID. */
async function selectEngine(signal?: AbortSignal, expected?: string) {
  const env = { ...process.env };
  const configured = env.HARNESS_DOCKER_CONTEXTS;
  const contexts = configured === undefined ? [undefined] : [...new Set(configured.split(",").map(s => s.trim()))];
  if (contexts.some(name => name !== undefined && (!/^\w[\w.-]*$/.test(name) || name === "default"))) {
    throw new CodingCommandError("Set HARNESS_DOCKER_CONTEXTS to a list of named Docker contexts.");
  }
  const start = !expected && contexts.length > 1 ? nextContext++ % contexts.length : 0;
  for (let i = 0; i < contexts.length; i++) {
    signal?.throwIfAborted();
    const name = contexts[(start + i) % contexts.length];
    if (name) {
      delete env.DOCKER_HOST;
      env.DOCKER_CONTEXT = name;
    }
    const id = await daemonId(env).catch(() => undefined);
    signal?.throwIfAborted();
    if (id && (!expected || id === expected)) return { id, env };
  }
  if (expected) throw new CodingCommandPending();
  throw new CodingCommandError("The command sandbox is unavailable. Check the Docker daemon and connection.");
}

/** Untracked, disposable snapshots keep the existing single-daemon fast path. */
export async function snapshotEnvironment(signal: AbortSignal) {
  return process.env.HARNESS_DOCKER_CONTEXTS === undefined ? { ...process.env } : (await selectEngine(signal)).env;
}

function lookup(thread: string) {
  return getDb().prepare("SELECT * FROM harness_coding_commands WHERE thread_key=?").get(thread) as Claim | undefined;
}

export function requireIdleCodingCommand(thread: string) {
  if (active.has(thread) || lookup(thread)) throw new CodingCommandPending();
}

async function release(claim: Claim, env: NodeJS.ProcessEnv, cancelOwn = false) {
  // Absence only counts on the original daemon. An error or a changed Docker
  // context must leave the reservation intact. A label covers a crash between
  // 'create' and recording its ID. A running predecessor isn't ours to kill.
  if (await daemonId(env) !== claim.daemon) throw new CodingCommandPending();
  for (let attempt = 0; attempt < 6; attempt++) {
    const result = await docker(env, ["container", "ls", "--all", "--no-trunc",
      "--filter", claim.container_id ? "id=" + claim.container_id : "label=" + label + "=" + claim.token,
      "--format", `{{.ID}} {{.State}} {{.Label "${label}"}}`]);
    if (!result) {
      if (await daemonId(env) !== claim.daemon) throw new CodingCommandPending();
      // A concurrent create may have recorded the ID since lookup. Never
      // clear the row on the strength of a scan from before that transition.
      const cleared = getDb().prepare(`DELETE FROM harness_coding_commands
        WHERE thread_key=? AND token=? AND container_id IS ?`)
        .run(claim.thread_key, claim.token, claim.container_id);
      if (!cleared.changes && lookup(claim.thread_key)) throw new CodingCommandPending();
      return;
    }
    const [id, state, marker, extra] = result.split(/\s+/);
    if (!fullId.test(id) || (claim.container_id && id !== claim.container_id) || marker !== claim.token || extra) {
      throw new CodingCommandPending();
    }
    const stopped = ["created", "exited", "dead"].includes(state);
    if (!stopped && !cancelOwn && state !== "removing") throw new CodingCommandPending();
    if (attempt === 0 && state !== "removing") {
      // Auto-removal can race this request. Require a subsequent successful
      // empty listing regardless of what the removal command reported.
      await docker(env, ["container", "rm", ...(!stopped && cancelOwn ? ["--force"] : []), id]).catch(() => {});
    }
    await delay(100);
  }
  throw new CodingCommandPending();
}

export async function reconcileCodingCommand(thread: string) {
  if (active.has(thread)) throw new CodingCommandPending();
  const claim = lookup(thread);
  if (claim) {
    const { env } = await selectEngine(undefined, claim.daemon);
    await release(claim, env);
  }
  requireIdleCodingCommand(thread);
}

export async function recoverCodingCommands() {
  const claims = getDb().prepare("SELECT thread_key FROM harness_coding_commands").all() as { thread_key: string }[];
  await Promise.all(claims.map(({ thread_key }) => reconcileCodingCommand(thread_key).catch(() => {
    console.warn("[coding] A prior sandbox command still needs verification before its thread can resume");
  })));
}

export async function drainCodingCommands() {
  await Promise.allSettled(active.values());
}

async function provision<T>(owner: CodingCommand, root: string, args: string[], signal: AbortSignal,
  run: (id: string, env: NodeJS.ProcessEnv) => Promise<T>) {
  const { id: daemon, env } = await selectEngine(signal);
  const claim: Claim = { thread_key: owner.thread, daemon, token: randomUUID(), container_id: null };
  signal.throwIfAborted();
  const db = getDb();
  const live = `SELECT 1 FROM coding_sessions c JOIN harness_sessions h ON h.session_id=c.opencode_session_id
    WHERE h.purpose='coding' AND h.thread=c.thread_key AND h.scope=c.channel_id
      AND c.thread_key=? AND h.session_id=? AND h.other_history_id=? AND c.status=? AND c.worktree_path=?`;
  const identity = [owner.thread, owner.sessionId, owner.candidate, owner.phase, root];
  const reserved = db.prepare(`INSERT INTO harness_coding_commands(thread_key,session_id,candidate,token,daemon)
    SELECT ?,?,?,?,? WHERE EXISTS (${live}) ON CONFLICT DO NOTHING`)
    .run(owner.thread, owner.sessionId, owner.candidate, claim.token, claim.daemon, ...identity);
  if (!reserved.changes) {
    if (lookup(owner.thread)) throw new CodingCommandPending();
    throw new CodingCommandError("The coding session changed before the command could start.");
  }

  let finished = false;
  try {
    const id = await docker(env, ["create", "--name", "slackode-" + claim.token, "--label", label + "=" + claim.token, ...args])
      .catch(() => {
        throw new CodingCommandError("Could not create the coding sandbox. Check the preloaded image and Docker configuration.");
      });
    if (!fullId.test(id) || await daemonId(env) !== claim.daemon) throw new CodingCommandPending();
    const ready = db.prepare(`UPDATE harness_coding_commands SET container_id=?
      WHERE token=? AND container_id IS NULL AND EXISTS (${live})`).run(id, claim.token, ...identity);
    if (!ready.changes) throw new CodingCommandError("The coding session changed before the command could start.");
    claim.container_id = id;
    signal.throwIfAborted();
    const result = await run(id, env);
    finished = true;
    return result;
  } finally {
    await release(claim, env, !finished && !!claim.container_id);
  }
}

export async function withCodingContainer<T>(owner: CodingCommand, root: string, args: string[],
  signal: AbortSignal, run: (id: string, env: NodeJS.ProcessEnv) => Promise<T>) {
  requireIdleCodingCommand(owner.thread);
  const operation = provision(owner, root, args, signal, run);
  active.set(owner.thread, operation);
  try {
    return await operation;
  } finally {
    active.delete(owner.thread);
  }
}
