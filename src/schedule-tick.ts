import { claimDueJob, getDueJobs, recordJobOutcome, type JobRow } from "./db/jobs.js";
import { nextCronRun } from "./schedule-parse.js";

const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;

/** One sequential pass by the scheduler owner. job.next_run_at retains the original slot. */
export async function runDueJobs(handlers: {
  run(job: JobRow): Promise<unknown>;
  skipped(job: JobRow, missedByMs: number): Promise<void>;
}, clock = Date.now): Promise<void> {
  const nowMs = clock();
  const due = getDueJobs(Math.floor(nowMs / 1000));
  for (const job of due) {
    // Claim the slot before running so a crash mid-run can't refire in a loop.
    const next = job.kind === "oneshot" ? null : nextCronRun(job.cron!, job.timezone, new Date(clock()));
    if (!claimDueJob(job, next)) continue;
    const missedByMs = nowMs - (job.next_run_at ?? 0) * 1000;
    if (missedByMs > CATCH_UP_WINDOW_MS) {
      recordJobOutcome(job, "skipped");
      await handlers.skipped(job, missedByMs);
      continue;
    }
    await handlers.run(job);
  }
}
