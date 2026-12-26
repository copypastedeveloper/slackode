import { createHash } from "node:crypto";
import { getDb } from "./index.js";

const digest = (key: string) => createHash("sha256").update(key).digest();

/** Supply as the dispatcher's claim callback. A second key can identify the
 * same message delivered under another envelope. Keep no event content. */
export function claimAgentEvent(eventKey: string, messageKey?: string): boolean {
  if (!eventKey.trim() || (messageKey !== undefined && !messageKey.trim())) throw new Error("Missing event key");
  return getDb().prepare(`INSERT INTO agent_event_claims(event_key, message_key)
    VALUES (?, ?) ON CONFLICT DO NOTHING`)
    .run(digest(eventKey), messageKey ? digest(messageKey) : null).changes === 1;
}
