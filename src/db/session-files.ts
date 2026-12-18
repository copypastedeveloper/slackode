import { getDb } from "./index.js";

type SessionKind = "qa" | "coding";

const mappings = {
  qa: { table: "sessions", id: "session_id" },
  coding: { table: "coding_sessions", id: "opencode_session_id" },
};

/** Look up files delivered to the current OpenCode session for this thread. */
export function attachedFiles(kind: SessionKind, threadKey: string, sessionId: string): Set<string> {
  const { table, id } = mappings[kind];
  const row = getDb().prepare(`SELECT attached_files FROM ${table} WHERE thread_key = ? AND ${id} = ?`)
    .get(threadKey, sessionId) as { attached_files: string } | undefined;
  return new Set(row ? JSON.parse(row.attached_files) : []);
}

/** Merge successful downloads only while the thread still maps to the same session. */
export function rememberFiles(kind: SessionKind, threadKey: string, sessionId: string, keys: string[]): void {
  if (!keys.length) return;
  const { table, id } = mappings[kind];
  const attached = attachedFiles(kind, threadKey, sessionId);
  for (const key of keys) attached.add(key);
  getDb().prepare(`UPDATE ${table} SET attached_files = ? WHERE thread_key = ? AND ${id} = ?`)
    .run(JSON.stringify([...attached]), threadKey, sessionId);
}
