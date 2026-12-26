import { test } from "node:test";
import assert from "node:assert/strict";
import { ActivityQueue, LinearClient, type ActivityOpts } from "./client.js";

test("a retried activity reuses its ID, so a lost response can't post it twice", async () => {
  const ids: Array<string | undefined> = [];
  const api = {
    createActivity: async (_sessionId: string, _content: unknown, opts: ActivityOpts = {}) => {
      ids.push(opts.id);
      if (ids.length === 1) throw new Error("socket hang up");
    },
  };
  const queue = new ActivityQueue(api, "session-1", [0]);
  await queue.push({ type: "response", body: "answer" });
  assert.equal(ids.length, 2);
  assert.ok(ids[0]);
  assert.equal(ids[1], ids[0]);
});

test("requires a confirmed activity ID and checks ambiguous sends against the owning session", async t => {
  const replies: unknown[] = [];
  const lookups: Array<{ query: string; variables: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "test", expires_in: 7200 });
    const request = JSON.parse(String(init.body));
    if (request.query.includes("ActivityReceipt")) lookups.push(request);
    return Response.json(replies.shift());
  });
  const client = new LinearClient("fixture", "fixture");
  const send = () => client.createActivity("session", { type: "response", body: "private question" }, { id: "receipt" });
  replies.push({ errors: [{ message: "private question" }] });
  await assert.rejects(send, { message: "Linear GraphQL error: HTTP 200" });
  for (const result of [{ success: false }, { success: true }, { success: true, agentActivity: { id: "other" } }]) {
    replies.push({ data: { agentActivityCreate: result } });
    await assert.rejects(send, /did not confirm/);
  }
  replies.push({ data: { agentActivityCreate: { success: true, agentActivity: { id: "receipt" } } } });
  await send();
  const check = (nodes: unknown, app = "owner", id = "session") => {
    replies.push({ data: { agentSession: { id, appUser: { id: app }, activities: { nodes } } } });
    return client.hasActivity("session", "owner", "receipt");
  };
  assert.equal(await check([{ id: "receipt" }]), true);
  assert.equal(await check([]), false);
  await assert.rejects(check([], "foreign"), /Invalid Linear/);
  await assert.rejects(check([], "owner", "another"), /Invalid Linear/);
  await assert.rejects(check([{ id: "unexpected" }]), /Invalid Linear/);
  await assert.rejects(check(null), /Invalid Linear/);
  assert.deepEqual(lookups[0].variables, { session: "session", filter: { id: { eq: "receipt" } } });
  assert.match(lookups[0].query, /includeArchived: true/);
  assert.doesNotMatch(JSON.stringify(lookups), /private question|content|body/);
});
