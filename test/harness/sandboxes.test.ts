import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runCommand } from "../../src/agents/commands.js";

const image = "slackode-commands:local";
delete process.env.HARNESS_DOCKER_CONTEXTS;

test("four concurrent command snapshots stay isolated across replacement and Stop",
  { skip: process.env.HARNESS_TEST_COMMANDS !== "1", timeout: 60_000 }, async t => {
    const tmp = mkdtempSync(join(tmpdir(), "harness-commands-"));
    const label = "slackode.probe=" + randomUUID();
    const oldPath = process.env.PATH;
    const oldToken = process.env.SLACK_BOT_TOKEN;
    // Label just this test's resources so readiness and cleanup checks ignore other Docker work.
    writeFileSync(join(tmp, "docker"), `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$1" = run ]; then shift; exec docker run --label "${label}" "$@"; fi
exec docker "$@"
`, { mode: 0o700 });
    process.env.PATH = tmp + ":" + oldPath;
    process.env.SLACK_BOT_TOKEN = "test-only";
    const stop = new AbortController();
    const group = new AbortController();
    t.after(() => {
      stop.abort();
      group.abort();
      process.env.PATH = oldPath;
      if (oldToken === undefined) delete process.env.SLACK_BOT_TOKEN;
      else process.env.SLACK_BOT_TOKEN = oldToken;
      rmSync(tmp, { recursive: true, force: true });
    });

    async function waitFor(count: number) {
      const deadline = performance.now() + 5_000;
      do {
        const ids = execFileSync("docker", ["ps", count ? "-q" : "-aq", "--filter", "label=" + label],
          { encoding: "utf8", timeout: 5000 }).trim().split("\n").filter(Boolean);
        if (ids.length === count) return;
        await sleep(100);
      } while (performance.now() < deadline);
      assert.fail(`Expected ${count} probe containers`);
    }

    const drafts = Array.from({ length: 4 }, () => {
      const dir = join(tmp, randomUUID());
      mkdirSync(dir);
      const marker = randomUUID();
      writeFileSync(join(dir, "draft"), marker);
      writeFileSync(join(dir, ".env"), "private");
      writeFileSync(join(dir, marker), "private to this draft");
      return { dir, marker };
    });

    const containers = new Set<string>();
    for (const round of [1, 2]) {
      const windows = await Promise.all(drafts.map(async ({ dir, marker }) => {
        const command = `set -eu
test -z "\${SLACK_BOT_TOKEN:-}"
test ! -e .env && test ! -e /var/run/docker.sock && test ! -e /sys/class/net/eth0 || exit 1
test ! -e /tmp/unsaved
test "$(ls -A | wc -l)" = 2
test -f "$(cat draft)"
printf '%s %s %s ' "$HOSTNAME" "$(cat draft)" "$(date +%s%3N)"
echo unsaved > draft
touch /tmp/unsaved
sleep 2
date +%s%3N`;
        const result = await runCommand(dir, image, command, group.signal);
        assert.equal(result.code, 0, result.output);
        const [host, saved, start, end] = result.output.trim().split(" ");
        containers.add(host);
        assert.equal(saved, marker);
        assert.equal(readFileSync(join(dir, "draft"), "utf8"), marker);
        return { start: Number(start), end: Number(end) };
      }));
      const overlap = Math.min(...windows.map(w => w.end)) - Math.max(...windows.map(w => w.start));
      assert.ok(overlap > 0, "The four commands never ran simultaneously");
      t.diagnostic(`Round ${round} overlapped for ${overlap} ms`);
      assert.equal(containers.size, round * drafts.length);
      await waitFor(0);
    }

    const slow = runCommand(drafts[0].dir, image, "sleep 30", stop.signal);
    const peer = runCommand(drafts[1].dir, image, "sleep 2; cat draft", group.signal);
    await waitFor(2);
    const start = performance.now();
    stop.abort();
    await assert.rejects(slow, { name: "AbortError" });
    const result = await peer;
    assert.equal(result.code, 0);
    assert.equal(result.output, drafts[1].marker);
    await waitFor(0);
    assert.ok(performance.now() - start < 5_000, "Stop and peer completion exceeded five seconds");
  });

test("job inputs are bounded and only the current run's regular files reach its sandbox",
  { skip: process.env.HARNESS_TEST_COMMANDS !== "1" }, async t => {
    const tmp = mkdtempSync("/tmp/command-input-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "marker"), "repo");
    const signal = AbortSignal.timeout(15_000);
    const runs = ["left", "right"].map(name => join(tmp, name));
    for (const dir of runs) {
      mkdirSync(dir);
      writeFileSync(join(dir, "report"), dir);
      writeFileSync(join(dir, "empty"), "");
      writeFileSync(join(dir, ".hidden"), "private");
    }
    symlinkSync(join(runs[1], "report"), join(runs[0], "linked"));
    await Promise.all(runs.map(async dir => {
      const command = `set -eu
test "$(cat marker)" = repo
cd "$SCRATCH_DIR"
test "$(cat report)" = "$SCRATCH_DIR"
test -f empty
test ! -s empty
test ! -e .hidden
test ! -e linked
test "$(ls .. | wc -l)" = 1
echo updated >> report`;
      const result = await runCommand(repo, image, command, signal, { scratch: dir });
      assert.equal(result.code, 0, result.output);
      assert.equal(readFileSync(join(dir, "report"), "utf8"), dir + "updated\n");
    }));
    let allowed = true;
    await assert.rejects(runCommand(repo, image, 'echo replaced > "$SCRATCH_DIR/report"', signal, {
      scratch: runs[0],
      readCheckout() {
        if (!allowed) throw new Error("Checkout revoked");
        allowed = false;
        return repo;
      },
    }), /Checkout revoked/);
    assert.equal(readFileSync(join(runs[0], "report"), "utf8"), runs[0] + "updated\n");
    truncateSync(join(runs[0], "report"), 16 * 1024 * 1024 + 1);
    await assert.rejects(runCommand(repo, image, "true", signal, { scratch: runs[0] }), /oversized job inputs/);
  });
