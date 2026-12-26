import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";

export type Runtime = "opencode" | "harness";

/** Applies only when opening a session. A changed rollout must never move a live thread. */
export function runtimeFor(scopeId?: string, purpose?: Purpose): Runtime {
  const configured = process.env.AGENT_RUNTIME ?? "opencode";
  if (configured !== "opencode" && configured !== "harness") throw new Error("Invalid AGENT_RUNTIME");
  const includes = (list?: string) => !!scopeId && list?.split(",").some(s => s.trim() === scopeId);
  if (includes(process.env.HARNESS_SCOPES)) return "harness";
  if (purpose === "qa" && includes(process.env.HARNESS_QA_SCOPES)) return "harness";
  return configured;
}

export function isHarness(sessionId: string): boolean {
  return sessionId.startsWith("harness_");
}

export function usesHarness(thread: string, scope: string): boolean {
  const row = getDb().prepare("SELECT session_id FROM sessions WHERE thread_key = ?").get(thread) as
    { session_id: string } | undefined;
  return row ? isHarness(row.session_id) : runtimeFor(scope, "qa") === "harness";
}

export function needsOpenCode(): boolean {
  return runtimeFor() === "opencode" ||
    !!getDb().prepare("SELECT 1 FROM sessions WHERE session_id NOT GLOB 'harness_*' LIMIT 1").get();
}

export type Purpose = "qa" | "coding" | "job" | "enrich" | "context";

export interface Binding {
  purpose: Purpose;
  scope: string;
  thread: string;
  /** Original conversation store scope for migrated Slack sessions only. */
  legacy_thread?: string | null;
  committed: number;
  revision?: string | null;
  history_id?: string | null;
  other_history_id?: string | null;
}

export function newHarnessSession(purpose: Purpose, scope: string, thread: string): string {
  const id = `harness_${randomUUID()}`;
  getDb().prepare("INSERT INTO harness_sessions(session_id, purpose, scope, thread) VALUES (?,?,?,?)")
    .run(id, purpose, scope, thread);
  return id;
}

export function bindingFor(id: string): Binding {
  const row = getDb().prepare("SELECT * FROM harness_sessions WHERE session_id = ?").get(id) as Binding | undefined;
  if (!row) throw new Error("Harness session binding is missing");
  return row;
}

/**
 * Keep the acknowledged record immutable while the worker prepares a new one.
 * The other slot holds either an interrupted candidate or the previous head.
 * Each reservation gets a fresh ID so a late answer cannot win a later turn.
 */
export function reserveHistory(id: string, binding: Binding) {
  const target = id + "." + randomUUID();
  const source = binding.history_id ?? id; // Pre-fork histories used the stable session ID.
  const discard = binding.other_history_id ?? null;
  const changed = getDb().prepare(`UPDATE harness_sessions SET other_history_id = ?
    WHERE session_id = ? AND purpose = ? AND scope = ? AND thread = ?
    AND committed = ? AND revision IS ? AND history_id IS ? AND other_history_id IS ?`)
    .run(target, id, binding.purpose, binding.scope, binding.thread,
      binding.committed, binding.revision ?? null, binding.history_id ?? null, discard);
  if (!changed.changes) throw new Error("Harness history reservation changed");
  return { source, target, discard };
}

export function markCommitted(id: string, binding: Binding, target: string, revision: string): void {
  const changed = getDb().prepare(`UPDATE harness_sessions SET
    other_history_id = CASE WHEN committed THEN coalesce(history_id, session_id) END,
    history_id = ?, committed = 1, revision = ?
    WHERE session_id = ? AND purpose = ? AND scope = ? AND thread = ?
    AND committed = ? AND revision IS ? AND history_id IS ? AND other_history_id = ?`)
    .run(target, revision, id, binding.purpose, binding.scope, binding.thread,
      binding.committed, binding.revision ?? null, binding.history_id ?? null, target);
  if (!changed.changes) throw new Error("Harness history changed before acknowledgement");
}
