import { strict as assert } from "node:assert";
import { describe, it, type TestContext } from "node:test";
import type { WebClient } from "@slack/web-api";
import { downloadTurnFiles, type SlackFile } from "./slack-files.js";

process.env.SESSIONS_DB_PATH = ":memory:";
const { getDb } = await import("../db/index.js");
const { saveSession, deleteSessionMapping } = await import("../db/sessions.js");
const { saveCodingSession, updateCodingSessionOpencode } = await import("../db/coding.js");
const { attachedFiles, rememberFiles } = await import("../db/session-files.js");

function file(id: string): SlackFile {
  return {
    id, name: "image.png", mimetype: "image/png", filetype: "png", size: 1,
    url_private: `https://files.slack.com/${id}`,
  };
}

function downloads(t: TestContext) {
  const ids: string[] = [];
  const client = {
    files: { info: async ({ file }: { file: string }) => { ids.push(file); return {}; } },
  } as unknown as WebClient;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("x"));
  return { ids, client, fetch };
}

describe("Slack turn attachments", () => {
  it("withholds the bot token from unexpected download origins", async (t) => {
    const { client, fetch } = downloads(t);
    for (const url of ["https://files.slack.com.example.org/a", "http://files.slack.com/a"]) {
      const result = await downloadTurnFiles(client, [{ ...file("A"), url_private_download: url }], []);
      assert.deepEqual(result.keys, []);
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("sends each file once, picks up new thread files and honors a deliberate re-share", async (t) => {
    const { client, ids } = downloads(t);
    const a = file("A"), b = file("B"), c = file("C");
    saveSession("t1", "first");
    const first = await downloadTurnFiles(client, [a], [a, b, b]);
    assert.deepEqual(ids, ["A", "B"]);
    rememberFiles("qa", "t1", "first", first.keys);
    const history = [a, b, c];
    const next = await downloadTurnFiles(client, [], history, attachedFiles("qa", "t1", "first"));
    assert.deepEqual(ids, ["A", "B", "C"]);
    assert.equal(next.files.length, 1);
    rememberFiles("qa", "t1", "first", next.keys);
    const seen = attachedFiles("qa", "t1", "first");
    const followup = await downloadTurnFiles(client, [], history, seen);
    assert.equal(followup.files.length, 0);
    assert.equal(followup.reused, true);
    await downloadTurnFiles(client, [a], history, seen);
    assert.deepEqual(ids, ["A", "B", "C", "A"]);
  });

  it("retries a failed download without resending the successful one", async (t) => {
    const { client, fetch, ids } = downloads(t);
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    const history = [file("A"), file("B"), { ...file("C"), mimetype: "text/plain" }];
    const first = await downloadTurnFiles(client, [], history);
    assert.deepEqual(first.keys, ["B"]);
    const next = await downloadTurnFiles(client, [], history, new Set(first.keys));
    assert.deepEqual(next.keys, ["A"]);
    assert.deepEqual(ids, ["A", "B", "A"]);
  });

  it("deduplicates files without IDs without storing private URLs", async (t) => {
    const { client, fetch } = downloads(t);
    const a = { ...file("A"), id: undefined };
    const b = { ...file("B"), id: undefined };
    const first = await downloadTurnFiles(client, [], [a, b, a]);
    assert.equal(first.files.length, 2);
    for (const key of first.keys) assert.match(key, /^[a-f0-9]{64}$/);
    await downloadTurnFiles(client, [], [a, b], new Set(first.keys));
    assert.equal(fetch.mock.callCount(), 2);
  });

  it("keeps the turn usable when attachment history cannot be read or written", () => {
    saveSession("t3", "qa3");
    const db = getDb();
    db.exec(`UPDATE sessions SET attached_files = 'invalid' WHERE thread_key = 't3'`);
    assert.equal(attachedFiles("qa", "t3", "qa3").size, 0);
    db.exec(`CREATE TEMP TRIGGER deny_files BEFORE UPDATE OF attached_files ON sessions
      WHEN NEW.thread_key = 't3' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
    assert.doesNotThrow(() => rememberFiles("qa", "t3", "qa3", ["A"]));
  });

  it("isolates coding and Q&A sessions and ignores late completions after replacement", () => {
    saveSession("t2", "qa1");
    rememberFiles("qa", "t2", "qa1", ["A"]);
    saveCodingSession({ threadKey: "t2", userId: "U", channelId: "C", repoName: "repo", branch: "b", worktreePath: "/tmp", port: 1234 });
    updateCodingSessionOpencode("t2", "code1");
    assert.equal(attachedFiles("coding", "t2", "code1").size, 0);
    rememberFiles("coding", "t2", "code1", ["B"]);
    assert.deepEqual([...attachedFiles("qa", "t2", "qa1")], ["A"]);
    assert.deepEqual([...attachedFiles("coding", "t2", "code1")], ["B"]);
    deleteSessionMapping("t2");
    saveSession("t2", "qa2");
    updateCodingSessionOpencode("t2", "code2");
    rememberFiles("qa", "t2", "qa1", ["C"]);
    rememberFiles("coding", "t2", "code1", ["D"]);
    assert.equal(attachedFiles("qa", "t2", "qa2").size, 0);
    assert.equal(attachedFiles("coding", "t2", "code2").size, 0);
  });
});
