/**
 * Entry point after transport verification and authorization. The adapter supplies
 * the trusted scope and identity. A webhook carrying a user conversation (e.g.
 * Linear) can be normalized to a message after verifying the sender.
 */
export interface Origin {
  workspace: string;
  source: string;
  scope: string;
  principal: string;
}

export type Trigger =
  | { kind: "message"; id: string; thread: string; text: string }
  | { kind: "webhook"; id: string; topic: string; payload: unknown }
  | { kind: "heartbeat"; job: string; scheduledAt: number }
  | { kind: "schedule"; job: string; scheduledAt: number };

export interface AgentDefinition {
  id: string;
  /** Omit unsupported triggers. Returning null skips inference and delivery. */
  triggers: {
    [K in Trigger["kind"]]?: (
      event: Extract<Trigger, { kind: K }>, origin: Origin,
    ) => string | null | Promise<string | null>;
  };
}

export interface Invocation {
  agent: string;
  origin: Origin;
  trigger: Trigger["kind"];
  eventKey: string;
  conversationKey: string;
  mode: "interactive" | "unattended";
  prompt: string;
}

/** Event-driven transports can reserve the same keys before routing commands,
 * attachments or messages. A new delivery in a thread gets a new event key. */
export function triggerKeys(agentId: string, origin: Origin, event: Trigger) {
  const { workspace, source, scope, principal } = origin;
  const namespace = [agentId, workspace, source, scope];
  if (![...namespace, principal].every(s => s?.trim())) throw new Error("Missing agent or origin");
  // The scheduled time is the intended slot, never the time a retry arrived.
  const scheduled = event.kind === "heartbeat" || event.kind === "schedule";
  if (scheduled && !Number.isSafeInteger(event.scheduledAt)) throw new Error("Invalid schedule slot");
  if (event.kind === "message" && !event.thread?.trim()) throw new Error("Missing message thread");
  const id = scheduled ? event.job : event.id;
  if (!id?.trim()) throw new Error("Missing event identity");
  const identity = scheduled ? [id, event.scheduledAt] : [id];
  const eventKey = JSON.stringify([...namespace, event.kind, ...identity]);
  return {
    eventKey,
    conversationKey: event.kind === "message" ? JSON.stringify([...namespace, "thread", event.thread]) : eventKey,
  };
}

export function createDispatcher<T>(agent: AgentDefinition, deps: {
  /** Atomically reserve the delivery or scheduled slot. The caller owns recovery of failed claims. */
  claim: (key: string) => boolean | Promise<boolean>;
  run: (request: Invocation) => Promise<T>;
}) {
  return async (origin: Origin, event: Trigger) => {
    const handlers = agent.triggers;
    if (!Object.hasOwn(handlers, event.kind) || !handlers[event.kind]) return { status: "unsupported" } as const;
    const { eventKey, conversationKey } = triggerKeys(agent.id, origin, event);
    if (!await deps.claim(eventKey)) return { status: "duplicate" } as const;

    let prompt: string | null;
    switch (event.kind) {
      case "message": prompt = await handlers.message!(event, origin); break;
      case "webhook": prompt = await handlers.webhook!(event, origin); break;
      case "heartbeat": prompt = await handlers.heartbeat!(event, origin); break;
      case "schedule": prompt = await handlers.schedule!(event, origin); break;
    }
    if (prompt === null) return { status: "quiet", eventKey } as const;
    if (!prompt.trim()) throw new Error("Empty agent prompt");

    const result = await deps.run({
      agent: agent.id, origin, trigger: event.kind, eventKey, prompt,
      mode: event.kind === "message" ? "interactive" : "unattended",
      conversationKey,
    });
    return { status: "ran", result } as const;
  };
}
