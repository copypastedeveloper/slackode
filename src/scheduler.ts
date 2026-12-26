import type { WebClient } from "@slack/web-api";
import { markOrphanedRuns, type JobRow } from "./db/jobs.js";
import { runDueJobs } from "./schedule-tick.js";
import { runJob } from "./job-runner.js";

const TICK_MS = 30_000;

let tickInterval: ReturnType<typeof setInterval> | undefined;
let running = false;

async function tick(client: WebClient): Promise<void> {
  if (running) return; // previous tick's runs still in flight
  running = true;
  try {
    await runDueJobs({
      run: job => runJob(job, client),
      async skipped(job, missedByMs) {
        console.warn(`[scheduler] ${job.name}: slot missed by ${Math.round(missedByMs / 3600000)}h — skipping`);
        await notifySkipped(client, job, missedByMs).catch((err) =>
          console.error(`[scheduler] skip-DM failed for ${job.name}:`, err),
        );
      },
    });
  } catch (err) {
    console.error("[scheduler] tick failed:", err);
  } finally {
    running = false;
  }
}

export function startScheduler(client: WebClient): void {
  if (tickInterval) return;
  const orphaned = markOrphanedRuns();
  if (orphaned > 0) console.warn(`[scheduler] marked ${orphaned} orphaned run(s) from a prior shutdown as errored`);
  tickInterval = setInterval(() => {
    tick(client).catch((err) => console.error("[scheduler] tick error:", err));
  }, TICK_MS);
  console.log(`[scheduler] started (tick every ${TICK_MS / 1000}s)`);
}

export function stopScheduler(): void {
  if (tickInterval) {
    clearInterval(tickInterval);
    tickInterval = undefined;
  }
}

async function notifySkipped(client: WebClient, job: JobRow, missedByMs: number): Promise<void> {
  const dm = await client.conversations.open({ users: job.created_by });
  if (!dm.channel?.id) return;
  await client.chat.postMessage({
    channel: dm.channel.id,
    text:
      `:fast_forward: Scheduled job \`${job.name}\` missed its slot by ~${Math.round(missedByMs / 3600000)}h ` +
      `(the bot was likely down) and was skipped. It will run at its next scheduled time.`,
  });
}
