import { randomUUID } from "node:crypto";
import { bindingFor, newHarnessSession } from "../../agents/runtime.js";
import type { ConversationContext } from "../../conversation-context.js";
import { decrypt, encrypt } from "../../crypto.js";
import { getDb } from "../../db/index.js";
import { getSessionId, saveSession } from "../../db/sessions.js";
import { retryWithDelays } from "../../utils/retry.js";
import type { ActivityContent, LinearApi, LinearIdentity } from "./client.js";
import { LINEAR_SCOPE_ID } from "./config.js";

export interface LinearInput {
  session: string;
  key: string;
  kind: "created" | "prompted" | "stop";
  question: string;
  context: ConversationContext;
}

interface Receipt {
  activity_id: string;
  organization_id: string;
  app_user_id: string;
  agent_session: string;
  event_key: string;
  session_id: string;
  state: "queued" | "running" | "ready" | "sending" | "done" | "interrupted";
  payload: string;
  iv: string;
  tag: string;
}

const thread = (session: string) => "linear:" + session;

function assertBinding(sessionId: string, key: string) {
  const binding = bindingFor(sessionId);
  if (binding.thread !== key || binding.scope !== LINEAR_SCOPE_ID || binding.purpose !== "qa" ||
      getSessionId(key) !== sessionId) {
    throw new Error("Invalid Linear session binding");
  }
}

function pack(id: string, value: LinearInput | ActivityContent) {
  return encrypt(JSON.stringify({ id, value }));
}

function unpack<T>(row: Receipt): T {
  const decoded = JSON.parse(decrypt(row.payload, row.iv, row.tag));
  if (decoded.id !== row.activity_id) throw new Error("Linear receipt mismatch");
  return decoded.value;
}

/** One local bot per state directory. The UUID stays the same through every delivery attempt. */
export class LinearInbox {
  private readonly owner: [string, string];
  constructor(identity: LinearIdentity) {
    this.owner = [identity.organizationId, identity.appUserId];
  }

  static recorded(input: LinearInput): boolean {
    return !!getDb().prepare("SELECT 1 FROM harness_linear_events WHERE agent_session=? AND event_key=?")
      .get(input.session, input.key);
  }

  // Signed and authorized by the caller. Pin the runtime before acknowledging
  // so a rollout change cannot move a queued event to another engine.
  admit(input: LinearInput): boolean {
    const db = getDb();
    return db.transaction(() => {
      if (LinearInbox.recorded(input)) return false;
      const foreign = db.prepare(`SELECT 1 FROM harness_linear_events WHERE agent_session=?
        AND (organization_id<>? OR app_user_id<>?)`).get(input.session, ...this.owner);
      if (foreign) return false;
      const key = thread(input.session);
      let sessionId = getSessionId(key);
      if (!sessionId) {
        sessionId = newHarnessSession("qa", LINEAR_SCOPE_ID, key);
        saveSession(key, sessionId, LINEAR_SCOPE_ID);
      } else assertBinding(sessionId, key);
      const id = randomUUID();
      const { ciphertext, iv, tag } = pack(id, input);
      db.prepare(`INSERT INTO harness_linear_events
        (activity_id,organization_id,app_user_id,agent_session,event_key,session_id,state,payload,iv,tag)
        VALUES (?,?,?,?,?,?,'queued',?,?,?)`)
        .run(id, ...this.owner, input.session, input.key, sessionId, ciphertext, iv, tag);
      return true;
    }).immediate();
  }

  queued(session: string, key: string) {
    const row = getDb().prepare(`SELECT * FROM harness_linear_events WHERE organization_id=?
      AND app_user_id=? AND agent_session=? AND event_key=? AND state='queued'`)
      .get(...this.owner, session, key) as Receipt | undefined;
    if (!row) return;
    assertBinding(row.session_id, thread(session));
    const input = unpack<LinearInput>(row);
    if (input.session !== session || input.key !== key) throw new Error("Invalid Linear event");
    return { input, id: row.activity_id };
  }

  /** Call once before admitting new work. A running tool might already have acted. */
  resume() {
    const db = getDb();
    db.prepare(`UPDATE harness_linear_events SET state='interrupted', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND state='running'`).run(...this.owner);
    // A Stop can arrive before the process dies but before the runner sees it.
    // Don't start earlier queued turns or send a reply that hasn't left the bot.
    // A send already in flight still needs reconciliation.
    db.prepare(`UPDATE harness_linear_events AS q SET state='done', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND state IN ('queued','ready') AND EXISTS (
        SELECT 1 FROM harness_linear_events AS s WHERE s.agent_session=q.agent_session AND s.session_id=q.session_id
          AND s.state='queued' AND s.event_key GLOB 'stop:*' AND s.rowid>q.rowid
      )`).run(...this.owner);
    return db.prepare(`SELECT activity_id,agent_session,event_key,state FROM harness_linear_events
      WHERE organization_id=? AND app_user_id=? AND state IN ('queued','ready','sending') ORDER BY rowid`)
      .all(...this.owner) as Pick<Receipt, "activity_id" | "agent_session" | "event_key" | "state">[];
  }

  begin(id: string, sessionId: string) {
    const changed = getDb().prepare(`UPDATE harness_linear_events SET state='running', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND activity_id=? AND session_id=? AND state='queued'`)
      .run(...this.owner, id, sessionId);
    if (!changed.changes) throw new Error("Linear request no longer queued for this session");
  }

  /** Called inside the transaction that publishes the new Harness history. */
  stage(id: string, sessionId: string, content: ActivityContent) {
    const { ciphertext, iv, tag } = pack(id, content);
    const changed = getDb().prepare(`UPDATE harness_linear_events SET state='ready',payload=?,iv=?,tag=?
      WHERE organization_id=? AND app_user_id=? AND activity_id=? AND session_id=? AND state='running'
        AND session_id=(SELECT session_id FROM sessions WHERE thread_key='linear:'||agent_session)`)
      .run(ciphertext, iv, tag, ...this.owner, id, sessionId);
    if (!changed.changes) throw new Error("Linear response no longer belongs to this turn");
  }

  settle(id: string) {
    // A failed or cancelled turn has no staged response. Leave any committed
    // response alone if a subsequent cleanup step threw.
    getDb().prepare(`UPDATE harness_linear_events SET state='done', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND activity_id=? AND state IN ('queued','running')`)
      .run(...this.owner, id);
  }

  stop(id: string) {
    // Cancel earlier unsent replies and queued events together with the Stop itself.
    getDb().prepare(`UPDATE harness_linear_events SET state='done', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND state IN ('queued','ready')
        AND session_id=(SELECT session_id FROM harness_linear_events WHERE activity_id=?)
        AND rowid <= (SELECT rowid FROM harness_linear_events WHERE activity_id=?)`)
      .run(...this.owner, id, id);
  }

  private finish(id: string) {
    getDb().prepare(`UPDATE harness_linear_events SET state='done', payload=NULL, iv=NULL, tag=NULL
      WHERE organization_id=? AND app_user_id=? AND activity_id=?`).run(...this.owner, id);
  }

  async deliver(id: string, api: LinearApi, delays: number[]) {
    try {
      await retryWithDelays(async () => {
        const row = getDb().prepare(`SELECT * FROM harness_linear_events
          WHERE organization_id=? AND app_user_id=? AND activity_id=? AND state IN ('ready','sending')`)
          .get(...this.owner, id) as Receipt | undefined;
        if (!row) return;
        assertBinding(row.session_id, thread(row.agent_session));
        if (row.state === "sending") {
          if (!api.hasActivity) throw new Error("Cannot verify Linear receipt");
          const found = await api.hasActivity(row.agent_session, row.app_user_id, id);
          if (found === true) {
            this.finish(id);
            return;
          }
          if (found !== false) throw new Error("Invalid Linear receipt");
          assertBinding(row.session_id, thread(row.agent_session));
        }
        const content = unpack<ActivityContent>(row);
        getDb().prepare("UPDATE harness_linear_events SET state='sending' WHERE activity_id=?").run(id);
        await api.createActivity(row.agent_session, content, { id });
        this.finish(id);
      }, delays);
    } catch {
      console.warn("[linear] Reply awaiting reconciliation", id);
    }
  }
}
