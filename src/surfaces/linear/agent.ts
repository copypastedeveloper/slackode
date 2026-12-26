/**
 * Linear agent surface: turns agent-session webhooks into Q&A turns and posts
 * the answers back as agent activities. Each Linear agent session is one
 * thread (`linear:<agentSessionId>`).
 */
import { usesHarness } from "../../agents/runtime.js";
import { LinearInbox, type LinearInput } from "./delivery.js";
import type { TurnRunner } from "../../turn-runner.js";
import { retryWithDelays } from "../../utils/retry.js";
import type { ConversationContext, SurfaceTraits } from "../../conversation-context.js";
import type { Surface } from "../types.js";
import { ACTIVITY_RETRY_DELAYS_MS, ActivityQueue, type LinearApi, type LinearIdentity } from "./client.js";
import { LINEAR_SCOPE_ID } from "./config.js";

interface LinearUser {
  id?: string;
  name?: string;
  email?: string;
}

/** The fields of an `AgentSessionEvent` webhook we use. */
interface AgentSessionEvent {
  type?: string;
  action?: string;
  organizationId?: string;
  appUserId?: string;
  promptContext?: string;
  agentSession?: {
    id?: string;
    creator?: LinearUser | null;
    issue?: { identifier?: string; title?: string; url?: string } | null;
  };
  agentActivity?: {
    id?: string;
    signal?: string | null;
    content?: { body?: string | null } | null;
    user?: LinearUser | null;
  } | null;
}

export const LINEAR_SURFACE: SurfaceTraits = {
  name: "Linear",
  messageNoun: "comments on a Linear issue, rendered as Markdown",
  formattingRules: ["Standard Markdown (headings, lists, tables, code blocks) renders normally in Linear."],
  notes: [
    "You were @mentioned in, or delegated, a Linear issue; the issue and its thread are in the user's question.",
    "Scheduling isn't available from Linear (it has to be set up in Slack), and memories must use `global` or `repo` scope, not `channel`.",
  ],
};

export interface LinearAgentDeps {
  linear: LinearApi;
  getIdentity: () => Promise<LinearIdentity>;
  /** Resolves once OpenCode is serving; events that arrive during boot wait for it. */
  ready: Promise<void>;
  runTurn: TurnRunner["runTurn"];
  stopThread: TurnRunner["stopThread"];
  activityRetryDelaysMs?: number[];
  identityRetryDelaysMs?: number[];
}

const STOPPED = "Stopped. I won't take any further action on this.";
const CAPPED_NOTE = "> ⚠️ I hit my time limit, so this is my best answer from what I gathered. It may be incomplete.\n\n";
/** Cap on remembered event keys and per-session activity queues. */
const MEMORY_LIMIT = 1000;

const threadKeyFor = (agentSessionId: string) => `linear:${agentSessionId}`;

function inputFrom(e: AgentSessionEvent): LinearInput | undefined {
  const session = e?.type === "AgentSessionEvent" && e.agentSession?.id;
  if (!session || typeof session !== "string") return;
  if (e.action === "created") {
    return { session, key: "created:" + session, kind: "created",
      question: typeof e.promptContext === "string" ? e.promptContext.trim() : "", context: contextFrom(e) };
  }
  const activity = e.agentActivity;
  if (e.action !== "prompted" || !activity?.id || typeof activity.id !== "string") return;
  const kind = activity.signal === "stop" ? "stop" : "prompted";
  const body = activity.content?.body;
  const question = typeof body === "string" ? body.trim() : "";
  if (!question && kind !== "stop") return;
  return { session, key: kind + ":" + activity.id, kind, question, context: contextFrom(e) };
}

function authorized(e: AgentSessionEvent, me: LinearIdentity) {
  return e.organizationId === me.organizationId && (!e.appUserId || e.appUserId === me.appUserId);
}

interface Receipt {
  store: LinearInbox;
  id: string;
  send: () => Promise<void>;
}

/** One turn in a Linear agent session. */
class LinearTurnSurface implements Surface {
  readonly kind = "linear";
  readonly scopeId = LINEAR_SCOPE_ID;
  readonly threadKey: string;
  // The runner serializes turns in a thread, so one run key per session is enough.
  readonly runKey: string;

  constructor(private readonly activities: ActivityQueue, agentSessionId: string, private readonly receipt?: Receipt) {
    this.threadKey = threadKeyFor(agentSessionId);
    this.runKey = this.threadKey;
  }

  begin(sessionId: string) {
    this.receipt?.store.begin(this.receipt.id, sessionId);
  }

  stageReply(markdown: string, { sessionId, capped }: { sessionId: string; capped: boolean }) {
    this.receipt?.store.stage(this.receipt.id, sessionId, {
      type: "response", body: capped ? CAPPED_NOTE + markdown : markdown,
    });
  }

  async stopped() {
    this.receipt?.store.settle(this.receipt.id);
  }

  async queued(): Promise<void> {
    await this.activities.push({ type: "thought", body: "Got it. I'll pick this up after the current answer." }, { ephemeral: true });
  }

  async reply(markdown: string, { capped, failed }: { capped: boolean; failed: boolean }): Promise<void> {
    if (this.receipt && !failed) return this.activities.enqueue(this.receipt.send);
    this.receipt?.store.settle(this.receipt.id);
    await this.activities.push(
      failed
        ? { type: "error", body: markdown }
        : { type: "response", body: capped ? CAPPED_NOTE + markdown : markdown },
    );
  }
}

export class LinearAgent {
  /** Per agent session, so activities post in order across turns. */
  private readonly activities = new Map<string, ActivityQueue>();
  private readonly seen = new Set<string>();
  /** Per agent session, so its events are handled in arrival order (a Stop can't overtake its mention). */
  private readonly inbox = new Map<string, Promise<void>>();
  private readonly turns = new Set<Promise<void>>();

  private store?: LinearInbox;
  private owner?: LinearIdentity;

  constructor(private readonly deps: LinearAgentDeps) {}

  /** Called once after authenticating the app, before accepting Harness work. */
  resume(me: LinearIdentity) {
    if (this.store) return;
    const store = new LinearInbox(me);
    const pending = store.resume();
    this.owner = me;
    this.store = store;
    for (const row of pending) {
      const receipt = this.receipt(store, row.activity_id);
      if (row.state !== "queued") {
        void this.activitiesFor(row.agent_session).enqueue(receipt.send);
        continue;
      }
      void this.enqueue(row.agent_session, async () => {
        const saved = store.queued(row.agent_session, row.event_key);
        if (saved) await this.dispatch(saved.input, receipt, true);
      });
    }
  }

  private receipt(store: LinearInbox, id: string): Receipt {
    return { store, id, send: () => store.deliver(id, this.deps.linear,
      this.deps.activityRetryDelaysMs ?? ACTIVITY_RETRY_DELAYS_MS) };
  }

  /** Called synchronously after signature verification and before the HTTP 200. */
  admit(e: AgentSessionEvent): boolean {
    const input = inputFrom(e);
    if (!input) return false;
    // A retired mapping must not turn a redelivery into a fresh OpenCode call.
    if (!usesHarness(threadKeyFor(input.session), LINEAR_SCOPE_ID)) return !LinearInbox.recorded(input);
    if (!this.owner || !this.store) throw new Error("Linear identity not ready");
    return authorized(e, this.owner) && this.store.admit(input);
  }

  /** Entry point for a verified webhook payload. Never throws. */
  async handle(payload: unknown): Promise<void> {
    const e = payload as AgentSessionEvent;
    const key = e?.agentSession?.id ?? "";
    return this.enqueue(key, () => this.handleEvent(e));
  }

  private async enqueue(key: string, handler: () => Promise<void>) {
    const next = (this.inbox.get(key) ?? Promise.resolve())
      .then(handler)
      .catch(() => console.error("[linear] Could not dispatch webhook event"));
    this.inbox.set(key, next);
    await next;
    if (this.inbox.get(key) === next) this.inbox.delete(key);
  }

  /** Resolves once no event or turn is pending (for tests). */
  async idle(): Promise<void> {
    while (this.inbox.size > 0 || this.turns.size > 0) {
      await Promise.all([...this.inbox.values(), ...this.turns]);
    }
    await Promise.all([...this.activities.values()].map((a) => a.flush()));
  }

  private async handleEvent(e: AgentSessionEvent): Promise<void> {
    const input = inputFrom(e);
    if (!input || !authorized(e, await this.identity())) return;
    if (this.store && LinearInbox.recorded(input)) {
      const saved = this.store.queued(input.session, input.key);
      if (saved) await this.dispatch(saved.input, this.receipt(this.store, saved.id));
      return;
    }
    await this.dispatch(input);
  }

  private async dispatch(input: LinearInput, receipt?: Receipt, recovering = false) {
    const { session: id, kind, question, context } = input;
    const key = JSON.stringify([id, input.key]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > MEMORY_LIMIT) this.seen.delete(this.seen.values().next().value!);

    const activities = this.activitiesFor(id);
    if (kind === "stop") {
      const hadWork = this.deps.stopThread(threadKeyFor(id));
      receipt?.store.stop(receipt.id);
      await activities.push({ type: "response", body: hadWork ? STOPPED : "Nothing was running, so there was nothing to stop." });
      return;
    }

    if (!recovering) {
      // Linear marks the session unresponsive without an activity within ~10s.
      void activities.push({ type: "thought", body: "Looking into this…" }, { ephemeral: kind === "prompted" });
    }
    if (!question) {
      receipt?.store.settle(receipt.id);
      void activities.push({ type: "error", body: "I couldn't find a question to answer." });
      return;
    }

    await this.deps.ready;
    const turn = this.answer(activities, id, question, context, receipt)
      .catch(() => console.error("[linear] Turn cleanup failed", receipt?.id));
    this.turns.add(turn);
    void turn.finally(() => this.turns.delete(turn));
  }

  /** The webhook was already acknowledged, so retry a failed identity lookup before dropping the event. */
  private async identity(): Promise<LinearIdentity> {
    return retryWithDelays(this.deps.getIdentity, this.deps.identityRetryDelaysMs ?? [1_000, 3_000]);
  }

  /** Most recently used last, so the oldest idle session is evicted first. */
  private activitiesFor(id: string): ActivityQueue {
    const a = this.activities.get(id) ?? new ActivityQueue(this.deps.linear, id, this.deps.activityRetryDelaysMs);
    this.activities.delete(id);
    this.activities.set(id, a);
    if (this.activities.size > MEMORY_LIMIT) this.activities.delete(this.activities.keys().next().value!);
    return a;
  }

  private async answer(activities: ActivityQueue, id: string, question: string, context: ConversationContext, receipt?: Receipt): Promise<void> {
    try {
      await this.deps.runTurn(new LinearTurnSurface(activities, id, receipt), {
        question,
        context,
        waitForRestart: true,
      });
    } catch (err) {
      if (receipt) {
        receipt.store.settle(receipt.id);
        console.error("[linear] Turn failed", receipt.id);
      } else console.error(`[linear] ${id}: turn failed:`, err);
      void activities.push({ type: "error", body: "Sorry, something went wrong while I was answering. Please try again." });
    }
  }
}

function contextFrom(e: AgentSessionEvent): ConversationContext {
  const user = (e.action === "prompted" ? e.agentActivity?.user : null) ?? e.agentSession?.creator ?? undefined;
  const issue = e.agentSession?.issue ?? undefined;
  return {
    surface: LINEAR_SURFACE,
    requester: { id: user?.id ?? "unknown", name: user?.name ?? "A Linear user", email: user?.email },
    place: {
      label: "Issue",
      id: issue?.identifier ?? "unknown",
      name: issue?.title ?? issue?.identifier ?? "Linear issue",
      url: issue?.url,
    },
  };
}
