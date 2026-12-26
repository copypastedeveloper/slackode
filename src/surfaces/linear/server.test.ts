import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { createLinearServer, listen } from "./server.js";

const SECRET = "server-test-secret";

async function withServer(fn: (base: string, events: unknown[]) => Promise<void>,
  admit?: (payload: Record<string, unknown>) => boolean): Promise<void> {
  const events: unknown[] = [];
  const server = createLinearServer({ webhookSecret: SECRET, admit, onEvent: (p) => events.push(p) });
  await listen(server, 0, "127.0.0.1");
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, events);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const tick = () => new Promise((r) => setImmediate(r));

test("serves /health, and rejects unknown paths and unsigned webhooks", async () => {
  await withServer(async (base, events) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/other`)).status, 404);
    const unsigned = await fetch(`${base}/webhooks/linear`, {
      method: "POST",
      body: JSON.stringify({ webhookTimestamp: Date.now() }),
    });
    assert.equal(unsigned.status, 401);
    await tick();
    assert.equal(events.length, 0);
  });
});

test("a signed webhook gets 200 and is handed off", async () => {
  await withServer(async (base, events) => {
    const raw = JSON.stringify({ type: "AgentSessionEvent", webhookTimestamp: Date.now() });
    const res = await fetch(`${base}/webhooks/linear`, {
      method: "POST",
      headers: { "Linear-Signature": crypto.createHmac("sha256", SECRET).update(raw).digest("hex") },
      body: raw,
    });
    assert.equal(res.status, 200);
    await tick();
    assert.deepEqual(events, [JSON.parse(raw)]);
  });
});

test("only admitted events are dispatched, and a failed write returns 503 for redelivery", async () => {
  await withServer(async (base, events) => {
    for (const [outcome, status] of [["failed", 503], ["accepted", 200], ["duplicate", 200]]) {
      const body = JSON.stringify({ outcome, webhookTimestamp: Date.now() });
      const response = await fetch(base + "/webhooks/linear", {
        method: "POST", body, headers: { "Linear-Signature": crypto.createHmac("sha256", SECRET).update(body).digest("hex") },
      });
      assert.equal(response.status, status);
      await tick();
    }
    assert.equal(events.length, 1);
    assert.equal((events[0] as { outcome: string }).outcome, "accepted");
  }, payload => {
    if (payload.outcome === "failed") throw new Error("disk full");
    return payload.outcome === "accepted";
  });
});
