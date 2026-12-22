import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, type TestContext } from "node:test";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { askQuestion } from "./opencode.js";

const part = (fields: object) => ({
  type: "message.part.updated", properties: { part: { sessionID: "s1", messageID: "assistant", ...fields } },
});
const QUESTION = { type: "message.updated", properties: { info: { sessionID: "s1", role: "user", id: "user" } } };
const STEP = part({ type: "step-start" });
const TEXT = part({ type: "text", text: "Looks fine so far." });
const TOOL = part({ type: "tool", callID: "c1", tool: "bash", state: { status: "running" } });
const IDLE = { type: "session.idle", properties: { sessionID: "s1" } };

/** An OpenCode server that plays back `events`, then closes the stream. */
async function ask(t: TestContext, events: object[]) {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/event")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
    } else {
      res.writeHead(204).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const customBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return askQuestion({
    sessionId: "s1", question: "q", customBaseUrl, customClient: createOpencodeClient({ baseUrl: customBaseUrl }),
  });
}

describe("askQuestion", () => {
  it("marks an answer as unfinished unless the model finished it", async (t) => {
    const done = await ask(t, [QUESTION, STEP, TEXT, part({ type: "step-finish", reason: "stop" }), IDLE]);
    assert.deepEqual([done.text, done.unfinished], ["Looks fine so far.", undefined]);
    for (const events of [[QUESTION, STEP, TEXT, TOOL, IDLE], [QUESTION, STEP, TEXT, part({ type: "step-finish", reason: "length" }), IDLE]]) {
      const cutOff = await ask(t, events);
      assert.deepEqual([cutOff.text, cutOff.unfinished], ["Looks fine so far.", true]);
    }
  });
});
