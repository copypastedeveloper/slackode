/** Stop and crash recovery with real Docker and a separate process per lost controller. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CodingCommand } from "../../src/agents/coding-sandbox.js";

const tmp = mkdtempSync(join(tmpdir(), "coding-commands-"));
delete process.env.HARNESS_DOCKER_CONTEXTS;
process.env.SESSIONS_DB_PATH = join(tmp, "sessions.db");
const db = await import("../../src/sessions.js");
const { bindingFor, newHarnessSession, reserveHistory } = await import("../../src/agents/runtime.js");
const { runCommand } = await import("../../src/agents/commands.js");
const { CodingCommandPending, reconcileCodingCommand, recoverCodingCommands, drainCodingCommands } =
  await import("../../src/agents/coding-sandbox.js");
const opts = { skip: process.env.HARNESS_TEST_COMMANDS !== "1", timeout: 45_000 };
const image = "slackode-commands:local";
const waitCommand = "touch /tmp/ready; until test -f /tmp/finish; do sleep 0.1; done; echo stale > source";

function session(thread: string) {
  assert.equal(db.getDb().name, process.env.SESSIONS_DB_PATH);
  const root = join(tmp, thread);
  mkdirSync(root);
  writeFileSync(join(root, "source"), "original");
  db.saveCodingSession({ threadKey: thread, userId: "U", channelId: "C", repoName: "demo",
    branch: thread, worktreePath: root, port: 0 });
  const sessionId = newHarnessSession("coding", "C", thread);
  db.updateCodingSessionOpencode(thread, sessionId);
  db.updateCodingSessionStatus(thread, "active");
  const next = (): CodingCommand => ({ thread, sessionId, phase: "active",
    candidate: reserveHistory(sessionId, bindingFor(sessionId)).target });
  const run = (coding: CodingCommand, command: string, signal = AbortSignal.timeout(30_000)) =>
    runCommand(root, image, command, signal, { coding, persist: ["source"] });
  return { root, next, run };
}

function claim(thread: string) {
  return db.getDb().prepare("SELECT * FROM harness_coding_commands WHERE thread_key=?").get(thread) as
    { token: string; container_id: string | null; daemon: string } | undefined;
}

function docker(...args: string[]) {
  return execFileSync("docker", args, { stdio: "pipe", encoding: "utf8", timeout: 5000 }).trim();
}
function container(token: string) {
  return docker("container", "ls", "--all", "--no-trunc", "--filter", "label=slackode.coding-command=" + token,
    "--format", "{{.ID}} {{.State}}");
}
async function until<T>(check: () => T) {
  const deadline = performance.now() + 12_000;
  do {
    const value = check();
    if (value) return value;
    await delay(75);
  } while (performance.now() < deadline);
  assert.fail("Timed out waiting for test container");
}

function ready(thread: string) {
  return until(() => {
    const row = claim(thread);
    if (row?.container_id && container(row.token) === row.container_id + " running") {
      try {
        docker("exec", row.container_id, "test", "-f", "/tmp/ready");
        return { ...row, id: row.container_id };
      } catch { /* snapshot is still loading */ }
    }
  });
}

function controller(root: string, coding: CodingCommand, crashBeforeId = false) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { getDb } from "./src/db/index.ts";
    import { runCommand } from "./src/agents/commands.ts";
    if (${crashBeforeId}) {
      getDb().function("interrupt", () => process.exit(75));
      getDb().exec("CREATE TEMP TRIGGER crash BEFORE UPDATE OF container_id ON harness_coding_commands BEGIN SELECT interrupt(); END");
    }
    await runCommand(${JSON.stringify(root)}, "${image}", ${JSON.stringify(waitCommand)}, AbortSignal.timeout(30_000),
      { coding: ${JSON.stringify(coding)}, persist: ["source"] });
  `], { stdio: ["ignore", "ignore", "inherit"] });
  return { child, exited: once(child, "exit") };
}

test.after(() => {
  if (!opts.skip) {
    for (const { token } of db.getDb().prepare("SELECT token FROM harness_coding_commands").all() as {token: string}[]) {
      const id = container(token).split(" ")[0];
      if (/^[0-9a-f]{64}$/.test(id)) docker("container", "rm", "--force", id);
    }
    db.closeDb();
  }
  rmSync(tmp, { recursive: true, force: true });
});

test("a live orphan blocks its thread across controller death until its command actually exits", opts, async t => {
  const { root, next, run } = session("orphan");
  const first = next();
  const { child, exited } = controller(root, first);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
  const { id, token, daemon } = await ready(first.thread);
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  await recoverCodingCommands();
  await assert.rejects(reconcileCodingCommand(first.thread), CodingCommandPending);
  const replacement = next();
  await assert.rejects(run(replacement, "echo too-soon > source"), CodingCommandPending);

  const other = session("other");
  assert.equal((await other.run(other.next(), "exit 42")).code, 42);
  assert.equal(container(token), id + " running");
  docker("exec", id, "touch", "/tmp/finish");
  await until(() => !container(token));

  // An empty listing on another engine cannot establish the previous command ended.
  const update = db.getDb().prepare("UPDATE harness_coding_commands SET daemon=? WHERE token=?");
  update.run("other-daemon", token);
  await assert.rejects(reconcileCodingCommand(first.thread), CodingCommandPending);
  assert.equal(claim(first.thread)?.token, token);
  update.run(daemon, token);
  await reconcileCodingCommand(first.thread);
  assert.equal(claim(first.thread), undefined);
  assert.equal(readFileSync(join(root, "source"), "utf8"), "original");
  await assert.rejects(run(first, "echo superseded > source"), /session changed/);
  const result = await run(replacement, "printf fresh > source");
  assert.deepEqual(result.outputs, [Buffer.from("fresh").toString("base64")]);
  assert.equal(claim(first.thread), undefined);
});

test("a crash between create and registration leaves only a stopped container, recovered by label", opts, async () => {
  const { root, next } = session("creating");
  const owner = next();
  const { exited } = controller(root, owner, true);
  assert.deepEqual(await exited, [75, null]);
  const row = claim(owner.thread);
  assert.ok(row && row.container_id === null);
  assert.match(container(row.token), /^[a-f0-9]{64} created$/);
  await recoverCodingCommands();
  assert.equal(container(row.token), "");
  assert.equal(claim(owner.thread), undefined);
});

test("configured Docker contexts route commands independently and recovery finds the original engine", opts, async t => {
  const host = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  if (!host.startsWith("unix://")) return t.skip("Local Docker socket required for temporary contexts");
  const config = join(tmp, "contexts");
  mkdirSync(config);
  // Real Docker contexts, private to this test. Both names use the local test
  // engine. Simulate a third, unrelated engine only for identity checks.
  for (const name of ["left", "right"]) {
    docker("--config", config, "context", "create", name, "--docker", "host=" + host);
  }
  const log = join(config, "routes");
  writeFileSync(join(config, "docker"), `#!/bin/sh
export PATH="\${PATH#*:}"
echo "$DOCKER_CONTEXT $1" >> "$DOCKER_CONFIG/routes"
if [ "$DOCKER_CONTEXT" = unrelated ]; then
  if [ "$1" = info ]; then echo unrelated-engine; exit 0; fi
  exit 1
fi
exec docker "$@"
`, { mode: 0o700 });
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, DOCKER_CONFIG: config, PATH: config + ":" + original.PATH,
    DOCKER_HOST: "unix://" + join(config, "offline.sock"), HARNESS_DOCKER_CONTEXTS: "left,right" };
  delete process.env.DOCKER_CONTEXT;
  const routes = () => readFileSync(log, "utf8").trim().split("\n");
  const { root, next, run } = session("pool");
  const owner = next();
  const [a, b] = await Promise.all([run(owner, "cat source"),
    runCommand(root, image, "cat source", AbortSignal.timeout(20_000))]);
  for (const result of [a, b]) assert.equal(result.output, "original");
  const create = routes().find(line => line.endsWith(" create"))!.split(" ")[0];
  assert.ok(["left", "right"].includes(create));
  assert.ok(routes().includes(create + " start"));
  assert.ok(routes().includes((create === "left" ? "right" : "left") + " run"));
  assert.equal(routes().filter(line => line.endsWith(" create")).length, 1);

  // A failure after selecting a live engine must never submit the command again.
  await assert.rejects(runCommand(root, "slackode-missing:" + owner.sessionId, "exit 0",
    AbortSignal.timeout(10_000), { coding: next() }), /preloaded image/);
  assert.equal(routes().filter(line => line.endsWith(" create")).length, 2);
  assert.equal(claim(owner.thread), undefined);

  process.env.HARNESS_DOCKER_CONTEXTS = "absent,right";
  const { exited } = controller(root, next(), true);
  assert.deepEqual(await exited, [75, null]);
  assert.ok(routes().includes("absent info"));
  assert.equal(routes().filter(line => line.endsWith(" create")).at(-1), "right create");
  const pending = claim(owner.thread)!;
  process.env.HARNESS_DOCKER_CONTEXTS = "unrelated,absent";
  await assert.rejects(reconcileCodingCommand(owner.thread), CodingCommandPending);
  assert.equal(claim(owner.thread)?.token, pending.token);
  assert.ok(!routes().includes("unrelated container"));
  process.env.HARNESS_DOCKER_CONTEXTS = "unrelated,left";
  const before = routes().length;
  await reconcileCodingCommand(owner.thread);
  assert.equal(claim(owner.thread), undefined);
  assert.ok(routes().slice(before).includes("left container"));
  assert.ok(!routes().includes("unrelated container"));

  // An invalid pool must not select the ambient Docker context.
  process.env.DOCKER_CONTEXT = "right";
  for (const names of ["left,,right", "default", "absent"]) {
    process.env.HARNESS_DOCKER_CONTEXTS = names;
    await assert.rejects(runCommand(root, image, "exit 0", AbortSignal.timeout(10_000)), /contexts|unavailable/);
  }
  assert.equal(routes().filter(line => line.endsWith(" run")).length, 1);
});

test("Stop waits for removal before returning control to another writer", opts, async t => {
  const { next, run } = session("stopping");
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const owner = next();
  const done = assert.rejects(run(owner, waitCommand, cancel.signal), { name: "AbortError" });
  const { token } = await ready(owner.thread);
  await assert.rejects(reconcileCodingCommand(owner.thread), CodingCommandPending);
  cancel.abort();
  await done;
  assert.equal(container(token), "");
  assert.equal(claim(owner.thread), undefined);
  await drainCodingCommands();
  await reconcileCodingCommand(owner.thread);
});

test("missing images and lost approval release the claim without starting a writer", opts, async () => {
  const { root, next, run } = session("revoked");
  const owner = next();
  const script = "echo private-command > source";
  await assert.rejects(runCommand(root, "slackode-missing:" + owner.sessionId, script,
    AbortSignal.timeout(10_000), { coding: owner }), err =>
    err instanceof Error && /preloaded image/.test(err.message) && !err.message.includes("private-command"));
  assert.equal(claim(owner.thread), undefined);
  const sql = db.getDb();
  let token = "";
  sql.function("record_token", (value: unknown) => { token = String(value); });
  sql.exec(`CREATE TEMP TRIGGER revoke AFTER INSERT ON harness_coding_commands BEGIN
    SELECT record_token(NEW.token);
    UPDATE coding_sessions SET status='suspended' WHERE thread_key=NEW.thread_key;
  END`);
  try {
    await assert.rejects(run(owner, script), /session changed/);
    assert.ok(token);
    assert.equal(container(token), "");
    assert.equal(claim(owner.thread), undefined);
  } finally {
    sql.exec("DROP TRIGGER revoke");
  }
});
