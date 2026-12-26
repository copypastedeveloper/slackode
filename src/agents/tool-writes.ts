import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";

export interface WriteTurn {
  sessionId: string;
  candidate: string;
}

interface WriteRecord {
  id: string;
  session_id: string;
  candidate: string;
  server: string;
  method: string;
  started_at: number;
  returned: number;
  resolution: "applied" | "absent" | null;
}

export function writeLabel(name: string) {
  return name.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 80);
}

export class UnconfirmedWrite extends Error {
  constructor(readonly receipt: string) {
    super("Tool write requires verification");
  }
}

// A new transcript in the same conversation must still honor a previous
// attempt's receipt. Jobs and helpers can reuse labels for unrelated runs.
const conversation = `session_id IN (
  SELECT prior.session_id FROM harness_sessions target JOIN harness_sessions prior
    ON prior.purpose=target.purpose AND prior.scope=target.scope AND prior.thread=target.thread
  WHERE target.session_id=? AND (target.purpose IN ('qa','coding') OR prior.session_id=target.session_id)
)`;

// A crash can leave a service change outside the saved conversation. Keep
// the receipt until the exact history candidate with its result commits.
// Never persist arguments, service responses, error bodies or credentials.
export async function runToolWrite<T>(turn: WriteTurn, server: string, method: string, send: () => Promise<T>) {
  const db = getDb();
  const { sessionId, candidate } = turn;
  const id = randomUUID();
  db.transaction(() => {
    const owned = db.prepare(`SELECT 1 FROM harness_sessions WHERE session_id=? AND other_history_id=?`)
      .get(sessionId, candidate);
    if (!owned) throw new Error("Tool request no longer owns the turn");
    const previous = db.prepare(`SELECT id FROM harness_tool_writes
      WHERE ${conversation} AND server=? AND method=? AND notified=0
        AND (resolution IS NULL OR resolution='applied') AND (candidate<>? OR returned=0) LIMIT 1`)
      .get(sessionId, server, method, candidate) as { id: string } | undefined;
    if (previous) throw new UnconfirmedWrite(previous.id);
    db.prepare(`INSERT INTO harness_tool_writes(id, session_id, candidate, server, method)
      VALUES (?,?,?,?,?)`).run(id, sessionId, candidate, server, method);
  }).immediate();
  try {
    const result = await send();
    const marked = db.prepare("UPDATE harness_tool_writes SET returned=1 WHERE id=? AND resolution IS NULL").run(id);
    if (!marked.changes) throw new UnconfirmedWrite(id);
    return result;
  } catch {
    // Even a transport error after dispatch can mean the change was applied.
    // Do not feed a retry instruction back to the model.
    throw new UnconfirmedWrite(id);
  }
}

export function toolHolds(sessionId: string) {
  return getDb().prepare(`SELECT * FROM harness_tool_writes
    WHERE ${conversation} AND notified=0 AND (resolution IS NULL OR resolution='applied') ORDER BY started_at,id`)
    .all(sessionId) as WriteRecord[];
}

// Called inside the same transaction as markCommitted. A timeout recovery
// candidate has a different ID and cannot consume the original receipts.
export function acknowledgeToolWrites(turn: WriteTurn, notified: readonly string[]) {
  const db = getDb();
  db.prepare(`DELETE FROM harness_tool_writes WHERE session_id=? AND candidate=?
    AND returned=1 AND resolution IS NULL`).run(turn.sessionId, turn.candidate);
  for (const id of notified) {
    db.prepare(`UPDATE harness_tool_writes SET notified=1 WHERE id=? AND ${conversation} AND resolution='applied'`)
      .run(id, turn.sessionId);
  }
}

export function pendingWrites() {
  return getDb().prepare(`SELECT * FROM harness_tool_writes WHERE resolution IS NULL ORDER BY started_at,id`)
    .all() as WriteRecord[];
}

export function reconcileWrite(id: string, decision: "applied" | "absent", reviewer: string,
  busy: (sessionId: string) => boolean) {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare("SELECT session_id FROM harness_tool_writes WHERE id=? AND resolution IS NULL")
      .get(id) as { session_id: string } | undefined;
    if (!row) return "missing";
    if (busy(row.session_id)) return "active";
    db.prepare(`UPDATE harness_tool_writes SET resolution=?, resolved_by=?, resolved_at=unixepoch(),
      notified=? WHERE id=? AND resolution IS NULL`).run(decision, reviewer, decision === "absent" ? 1 : 0, id);
    return "recorded";
  }).immediate();
}
