import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { SQSClient } from "@aws-sdk/client-sqs";
import type { WebClient } from "@slack/web-api";
import type { RunTurn, TurnOutcome } from "../turn-runner.js";

process.env.SESSIONS_DB_PATH = ":memory:";
const { parseReview, pollReviews, reviewAlert } = await import("./review-queue.js");
const { buildPrefix } = await import("../context-prefix.js");
const { getSessionId, isSessionCompacted, saveSession, setChannelAgent } = await import("../sessions.js");

const alert = { id: "m1", channel: "C1", text: "HIGH alert" };

function fakeSlack({ error }: { error?: string } = {}) {
  const posts: Array<{ channel: string; thread_ts?: string; text: string }> = [];
  const client = {
    chat: {
      postMessage: async (msg: (typeof posts)[number]) => {
        if (error) throw new Error(error);
        posts.push(msg);
        return { ts: `9.${posts.length}` };
      },
    },
  } as unknown as WebClient;
  return { client, posts };
}

/** A turn that answers with `text`, or ends early with `outcome`. */
const turn = (
  text: string, { capped = false, failed = false, unfinished = false, outcome = "answered" as TurnOutcome } = {},
): RunTurn =>
  async (surface) => {
    if (outcome === "answered") await surface.reply(text, { sessionId: "s1", capped, failed, unfinished });
    return outcome;
  };

describe("alert reviews", () => {
  it("post nothing when there is no problem", async () => {
    for (const text of [
      "NO_POST",
      "I checked the source's hour.\nIt is a known partner.\n\n**NO_POST**",
      "NO_POST\n\nThe source is a known partner.",
      "<post>\nNO_POST\n</post>\nEvidence:\n```\n10 requests, all 200\n```",
      "<post>NO_POST</post>",
      "This doesn't need `<post>...</post>`: it is a known partner.\n\nNO_POST",
    ]) {
      const { client, posts } = fakeSlack();
      await reviewAlert(client, alert, turn(text));
      assert.deepEqual(posts, [], text);
    }
  });

  it("start a thread with only the finding, and let mentions there continue the session", async () => {
    const { client, posts } = fakeSlack();
    await reviewAlert(client, alert, turn(
      "I'll put it in <post>.\n<post>\nCredential stuffing:\n```\n40 failed logins\n```\n</post>\nMy notes:\n```\nraw log\n```\nNO_POST",
    ));
    assert.equal(posts.length, 1);
    const [{ channel, thread_ts, text }] = posts;
    assert.deepEqual([channel, thread_ts], ["C1", undefined]);
    assert.match(text, /^Credential stuffing:[\s\S]*40 failed logins/);
    assert.doesNotMatch(text, /notes|raw log|NO_POST/);
    assert.equal(getSessionId("9.1"), "s1");
    assert.equal(isSessionCompacted("9.1"), true, "the first mention gets the standard instructions");
  });

  it("post every finding, even one that quotes the markers", async () => {
    const { client, posts } = fakeSlack();
    await reviewAlert(client, alert, turn(
      "<post>\nUsernames tried:\n- admin\n- NO_POST\n- INCOMPLETE\n</post>\nThat was one.\n<post>Account takeover.</post>",
    ));
    assert.match(posts[0].text, /admin[\s\S]*NO_POST[\s\S]*INCOMPLETE[\s\S]*Account takeover/);
    assert.doesNotMatch(posts[0].text, /That was one/);
  });

  it("say when a finding was cut short", async () => {
    for (const meta of [{ capped: true }, { unfinished: true }]) {
      const { client, posts } = fakeSlack();
      await reviewAlert(client, alert, turn("<post>Credential stuffing.</post>", meta));
      assert.match(posts[0].text, /may be incomplete[\s\S]*Credential stuffing/);
    }
  });

  it("fail without posting when the review didn't reach a conclusion", async () => {
    for (const [text, meta] of [
      ["Sorry, I ran out of time.", { failed: true }],
      ["<post>Credential stuffing.</post>", { failed: true }],
      ["NO_POST", { capped: true }],
      ["One more check.\n\nNO_POST", { unfinished: true }],
      ["The log search failed.\nINCOMPLETE", {}],
      ["**INCOMPLETE**: the log search failed.\n\nNO_POST", {}],
      ["<post>\nINCOMPLETE: the log search failed.\n</post>", {}],
      ["NO_POST was my first thought, but it might be abuse.", {}],
      ["I can't conclude NO_POST", {}],
      ["<post></post>", {}],
      ["<post>NO_POST, probably</post>", {}],
      ["<post>Credential stuff", {}],
      ["", {}],
      ["", { outcome: "stopped" }],
    ] as const) {
      const { client, posts } = fakeSlack();
      await assert.rejects(reviewAlert(client, alert, turn(text, meta)), /the review/, text);
      assert.deepEqual(posts, []);
    }
  });

  it("fail when Slack rejects the finding", async () => {
    const { client } = fakeSlack({ error: "not_in_channel" });
    await assert.rejects(reviewAlert(client, alert, turn("<post>Credential stuffing.</post>")), /not_in_channel/);
  });

  it("start each attempt in a fresh session and wait out a restart", async () => {
    const { client } = fakeSlack();
    saveSession("review:m1", "stuck", "C1");
    const seen: unknown[] = [];
    await reviewAlert(client, alert, async (surface, request) => {
      seen.push(surface.threadKey, getSessionId(surface.threadKey), surface.scopeId, request.waitForRestart);
      return turn("NO_POST")(surface, request);
    });
    assert.deepEqual(seen, ["review:m1", undefined, "C1", true]);
  });

  it("keep the review rules apart from the alert, without the scheduler tools", async () => {
    const { client } = fakeSlack();
    setChannelAgent("C1", "alerts", "build");
    await reviewAlert(client, alert, async (surface, request) => {
      const prefix = buildPrefix({ ctx: request.context, isNew: true, mode: "qa" });
      assert.match(prefix, /UNATTENDED REVIEW[\s\S]*<post>[\s\S]*NO_POST[\s\S]*INCOMPLETE[\s\S]*<\/instructions>/);
      assert.equal(request.question, "HIGH alert");
      assert.equal(request.agent, "build-noscheduler");
      return turn("NO_POST")(surface, request);
    });
  });
});

describe("the review queue", () => {
  const queueUrl = "https://sqs.example/reviews";
  const message = { MessageId: "m1", ReceiptHandle: "r1", Body: JSON.stringify({ channel: "C1", text: "HIGH alert" }) };

  /** Delivers `messages` one at a time, then stops the poller. */
  async function poll(messages: Array<typeof message | Error>, review: (alert: unknown) => Promise<void>) {
    const controller = new AbortController();
    const received: unknown[] = [];
    const deleted: unknown[] = [];
    const sqs = {
      send: async ({ constructor: { name }, input }: { constructor: { name: string }; input: object }) => {
        if (name === "DeleteMessageCommand") return void deleted.push(input);
        received.push(input);
        const next = messages.shift();
        if (!next) controller.abort();
        if (next instanceof Error) throw next;
        return { Messages: next && [next] };
      },
    } as unknown as SQSClient;
    await pollReviews(sqs, queueUrl, review, controller.signal, 1);
    return { received, deleted };
  }

  it("removes an alert only after its review finishes", async (t) => {
    t.mock.method(console, "error", () => {});
    const reviewed: unknown[] = [];
    const { received, deleted } = await poll(
      [new Error("queue unavailable"), { ...message, ReceiptHandle: "bad", Body: "{}" }, { ...message, ReceiptHandle: "failed" }, message],
      async (a) => {
        reviewed.push(a);
        if (reviewed.length === 1) throw new Error("the review didn't finish");
      },
    );
    assert.deepEqual(received[0], { QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 20, VisibilityTimeout: 1800 });
    assert.deepEqual(reviewed, [alert, alert]);
    assert.deepEqual(deleted, [{ QueueUrl: queueUrl, ReceiptHandle: "r1" }]);
  });

  it("rejects messages without a channel or text", () => {
    assert.deepEqual(parseReview(message), alert);
    for (const Body of ["{}", "not json", '{"channel":"C1"}', '{"channel":"","text":"x"}', undefined]) {
      assert.throws(() => parseReview({ ...message, Body }));
    }
  });
});
