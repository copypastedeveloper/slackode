import { getDb } from "./index.js";

type SessionKind = "qa" | "coding";

const mappings = {
  qa: { table: "sessions", id: "session_id" },
  coding: { table: "coding_sessions", id: "opencode_session_id" },
};

/**
 * Keep file identities across compaction of the same session. Replaying the
 * original attachments could immediately exhaust the recovered context.
 */
export function attachedFiles(kind: SessionKind, threadKey: string, sessionId: string): Set<string> {
  const { table, id } = mappings[kind];
  try {
    const row = getDb().prepare(`SELECT attached_files FROM ${table} WHERE thread_key = ? AND ${id} = ?`)
      .get(threadKey, sessionId) as { attached_files: string } | undefined;
    return new Set(row ? JSON.parse(row.attached_files) : []);
  } catch {
    console.warn("[files] Could not read session attachment history, including thread files.");
    return new Set();
  }
}

/** Merge successful downloads only while the thread still maps to the same session. */
export function rememberFiles(kind: SessionKind, threadKey: string, sessionId: string, keys: string[]): void {
  if (!keys.length) return;
  const { table, id } = mappings[kind];
  try {
    const db = getDb();
    db.transaction(() => {
      const attached = attachedFiles(kind, threadKey, sessionId);
      for (const key of keys) attached.add(key);
      db.prepare(`UPDATE ${table} SET attached_files = ? WHERE thread_key = ? AND ${id} = ?`)
        .run(JSON.stringify([...attached]), threadKey, sessionId);
    }).immediate();
  } catch {
    console.warn("[files] Could not save session attachment history, files may be sent again.");
  }
}
