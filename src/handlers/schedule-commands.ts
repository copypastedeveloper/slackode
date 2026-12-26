import type { WebClient } from "@slack/web-api";
import { hasRole } from "../sessions.js";
import {
  createJob, getJob, listJobs, deleteJob, setJobEnabled, countActiveJobsByUser,
  decrementProbation, getRecentRuns, getJobCost, type JobRow,
} from "../db/jobs.js";
import { parseSchedulePhrase, looksLikeCron, nextCronRun, validateCron, validateMinInterval } from "../schedule-parse.js";
import { MAX_ACTIVE_JOBS_PER_USER, MIN_JOB_INTERVAL_MINUTES } from "../constants.js";
import { JOB_ACCESS_ERROR, runJob } from "../job-runner.js";
import { isConversationMember } from "../utils/slack-context.js";
import { formatRuntimeCosts, formatTokensAndCost } from "./stats-commands.js";

const DEFAULT_TZ = process.env.JOBS_DEFAULT_TZ || "America/Chicago";

const HELP = [
  "*Scheduled jobs* — recurring work the bot does unattended (queries, analysis, digests), posting results to a channel. For static reminders, use Slack's `/remind` instead.",
  "",
  "• `schedule add <name> \"<when>\" <prompt>` — posts every run",
  "  e.g. `schedule add repo-digest \"every friday at 4pm\" Summarize this week's merged changes and flag anything risky.`",
  "• `schedule watch <name> \"<when>\" <prompt>` — posts *only* when something warrants attention",
  "  e.g. `schedule watch error-trends \"every 15 minutes\" Check OpenSearch for new error trends and raise anything that looks like an incident.`",
  "• `\"<when>\"` takes plain English (`\"every weekday at 9am\"`, `\"mondays at 8:30am\"`, `\"every 15 minutes\"`) or a cron expression. Flags: `--tz <zone>`, `--channel <#chan>`.",
  "• `schedule list` (your jobs) / `schedule list --all` (everyone's) / `schedule show <name>`",
  "• `schedule run <name>` — fire it now",
  "• `schedule pause <name>` / `schedule resume <name>` / `schedule delete <name>`",
  "",
  "Creating a job runs it immediately: the result comes to your DM for review. *Approve* activates the job without posting the draft (it posts on its schedule); *Approve & post* also publishes that draft now; *Needs work* starts a thread where you describe changes conversationally; *Pause job* stops it.",
  `Limits: ${MAX_ACTIVE_JOBS_PER_USER} active jobs per person, nothing more frequent than every ${MIN_JOB_INTERVAL_MINUTES} minutes. You manage your own jobs; developers can manage anyone's.`,
].join("\n");

/**
 * Handle `schedule ...` commands. Returns a reply string, or undefined when
 * the message isn't a schedule command (falls through to Q&A).
 */
export async function handleScheduleCommand(
  question: string,
  channelId: string,
  userId: string,
  client: WebClient,
): Promise<string | undefined> {
  const match = question.match(/^schedule\s*(.*)$/is);
  if (!match) return undefined;
  const rest = match[1].trim();

  if (!rest || /^help$/i.test(rest)) return HELP;

  const [sub] = rest.split(/\s+/, 1);
  const args = rest.slice(sub.length).trim();

  switch (sub.toLowerCase()) {
    case "list":
      return renderList(userId, args);
    case "show":
      return renderShow(args, userId);
    case "add":
      return handleAdd(args, channelId, userId, "cron");
    case "watch":
      return handleAdd(args, channelId, userId, "watcher");
    case "pause":
      return toggle(args, false, userId);
    case "resume":
      return toggle(args, true, userId);
    case "delete":
      return handleDelete(args, userId);
    case "approve":
      return handleApprove(args, userId, client);
    case "run":
      return handleRun(args, client, userId);
    default:
      return HELP;
  }
}

/** Anyone can manage their own jobs; developers can manage anyone's. */
function requireOwnerOrDev(job: JobRow, userId: string): string | undefined {
  if (job.created_by === userId || hasRole(userId, "developer")) return undefined;
  return `\`${job.name}\` belongs to <@${job.created_by}> — only they (or a developer) can manage it.`;
}

/** Enforce the per-person active-job cap; `exclude` skips the job being resumed. */
function checkJobCap(userId: string): string | undefined {
  if (countActiveJobsByUser(userId) >= MAX_ACTIVE_JOBS_PER_USER) {
    return `You already have ${MAX_ACTIVE_JOBS_PER_USER} active jobs (the per-person limit). Pause or delete one first — \`schedule list\` to review.`;
  }
  return undefined;
}

function handleAdd(args: string, channelId: string, userId: string, kind: "cron" | "watcher"): string {
  // schedule add|watch <name> "<when>" [--tz <zone>] [--channel <#C…|…>] <prompt…>
  const m = args.match(/^(\S+)\s+"([^"]+)"\s+([\s\S]+)$/);
  if (!m) {
    return kind === "watcher"
      ? 'Usage: `schedule watch <name> "<when>" <prompt>` — e.g. `schedule watch error-trends "every 15 minutes" Check OpenSearch for new error trends and raise anything that looks like an incident.`'
      : 'Usage: `schedule add <name> "<when>" <prompt>` — e.g. `schedule add repo-digest "every friday at 4pm" Summarize this week\'s merged changes and flag anything risky.`';
  }
  const [, name, when] = m;
  let prompt = m[3].trim();

  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) {
    return "Job names must be alphanumeric with dashes (e.g. `ai-utilization-weekly`).";
  }
  if (getJob(name)) {
    return `A job named \`${name}\` already exists. Pick another name or \`schedule delete ${name}\` first.`;
  }

  let timezone = DEFAULT_TZ;
  const tzMatch = prompt.match(/^--tz\s+(\S+)\s+([\s\S]+)$/);
  if (tzMatch) {
    timezone = tzMatch[1];
    prompt = tzMatch[2].trim();
  }
  let targetChannel = channelId;
  const chanMatch = prompt.match(/^--channel\s+<#([A-Z0-9]+)(?:\|[^>]*)?>\s+([\s\S]+)$/);
  if (chanMatch) {
    targetChannel = chanMatch[1];
    prompt = chanMatch[2].trim();
  }
  if (!prompt) return "The job needs a prompt describing what to do.";

  const capError = checkJobCap(userId);
  if (capError) return capError;

  // "<when>" accepts plain English or a raw cron expression.
  let cron: string;
  let whenDesc: string;
  if (looksLikeCron(when)) {
    const cronError = validateCron(when, timezone);
    if (cronError) return cronError;
    cron = when;
    whenDesc = `\`${cron}\``;
  } else {
    const parsed = parseSchedulePhrase(when);
    if (!parsed) {
      return `I couldn't parse "${when}". Try phrases like \`"every weekday at 9am"\`, \`"fridays at 8:30am"\`, \`"every 15 minutes"\` — or a cron expression.`;
    }
    const cronError = validateCron(parsed.cron, timezone);
    if (cronError) return cronError;
    cron = parsed.cron;
    whenDesc = `${parsed.description} (\`${cron}\`)`;
  }

  const intervalError = validateMinInterval(cron, timezone, MIN_JOB_INTERVAL_MINUTES);
  if (intervalError) return intervalError;

  if (!nextCronRun(cron, timezone)) return "That schedule never fires.";

  // Fire immediately: the review run lands in the owner's DM, then the
  // schedule takes over at its natural next slot.
  const job = createJob({
    name, kind, cron, timezone,
    channelId: targetChannel, prompt, createdBy: userId,
    nextRunAt: Math.floor(Date.now() / 1000) - 1,
  });

  const watcherNote = kind === "watcher"
    ? " It only posts when something warrants attention — quiet runs are normal."
    : "";
  return [
    `:calendar: Created ${kind === "watcher" ? "watcher" : "job"} \`${job.name}\` — ${whenDesc} (${timezone}), posting to <#${targetChannel}>.${watcherNote}`,
    `Running it now — the result lands in your DM within a minute for review. Approve it there and the job goes live.`,
  ].join("\n");
}

function toggle(name: string, enabled: boolean, userId: string): string {
  const job = getJob(name.trim());
  if (!job) return unknownJob(name);
  const denied = requireOwnerOrDev(job, userId);
  if (denied) return denied;
  if (enabled) {
    if (job.kind === "oneshot") return `\`${job.name}\` is a one-time job and can't be resumed.`;
    if (!job.cron) return `\`${job.name}\` has no schedule to resume.`;
    const capError = checkJobCap(job.created_by);
    if (capError) return capError;
    const nextRunAt = nextCronRun(job.cron, job.timezone);
    setJobEnabled(job.id, true, nextRunAt);
    return `:arrow_forward: Resumed \`${job.name}\` — next run ${nextRunAt ? fmtTime(nextRunAt) : "never"}.`;
  }
  setJobEnabled(job.id, false);
  return `:double_vertical_bar: Paused \`${job.name}\`. \`schedule resume ${job.name}\` to re-enable.`;
}

function handleDelete(name: string, userId: string): string {
  const job = getJob(name.trim());
  if (!job) return unknownJob(name);
  const denied = requireOwnerOrDev(job, userId);
  if (denied) return denied;
  deleteJob(job.id);
  return `:wastebasket: Deleted \`${job.name}\` and its run history.`;
}

async function handleApprove(name: string, userId: string, client: WebClient): Promise<string> {
  const job = getJob(name.trim());
  if (!job) return unknownJob(name);
  const denied = requireOwnerOrDev(job, userId);
  if (denied) return denied;
  if (job.probation_remaining <= 0) return `\`${job.name}\` is already out of probation.`;
  if (!await isConversationMember(client, job.channel_id, job.created_by)) return JOB_ACCESS_ERROR;
  if (!decrementProbation(job.id, job.revision)) return "The job changed or is waiting for its owner. Check its current status before approving.";
  const left = job.probation_remaining - 1;
  return left > 0
    ? `:white_check_mark: Approved. ${left} probation run${left === 1 ? "" : "s"} left for \`${job.name}\`.`
    : `:white_check_mark: Approved — \`${job.name}\` is out of probation and will post directly to <#${job.channel_id}>.`;
}

function handleRun(name: string, client: WebClient, userId: string): string {
  const job = getJob(name.trim());
  if (!job) return unknownJob(name);
  const denied = requireOwnerOrDev(job, userId);
  if (denied) return denied;
  if (job.owner_pending) return "This older job has no verified owner. Have the owner recreate it before running it.";
  // Fire and forget — the runner reports its own outcome (post or failure DM).
  runJob(job, client, { manual: true }).catch((err) =>
    console.error(`[jobs] manual run of ${job.name} failed:`, err),
  );
  return `:rocket: Running \`${job.name}\` now — results will post to <#${job.channel_id}>.`;
}

function renderList(userId: string, args: string): string {
  const all = /(^|\s)--all(\s|$)/i.test(args);
  const jobs = listJobs().filter((j) => all || j.created_by === userId);
  if (jobs.length === 0) {
    return all
      ? "No scheduled jobs yet. `schedule help` to create one."
      : "You have no scheduled jobs. `schedule list --all` to see everyone's, or `schedule help` to create one.";
  }
  const lines = jobs.map((j) => {
    const state = j.enabled ? (j.next_run_at ? `next ${fmtTime(j.next_run_at)}` : "no next run") : "paused";
    const probation = j.probation_remaining > 0 ? ` · :test_tube: ${j.probation_remaining} approvals left` : "";
    const owner = all ? ` · <@${j.created_by}>` : "";
    return `• \`${j.name}\` — ${j.kind} \`${j.cron ?? ""}\` → <#${j.channel_id}> (${state}${j.last_status ? ` · last: ${j.last_status}` : ""}${probation})${owner}`;
  });
  const header = all ? "*Scheduled jobs (all)*" : "*Your scheduled jobs*";
  return [header, ...lines].join("\n");
}

function renderShow(name: string, userId: string): string {
  const job = getJob(name.trim());
  if (!job) return unknownJob(name);
  // Full details (prompt, run history) are visible only to the owner or a developer.
  if (job.created_by !== userId && !hasRole(userId, "developer")) {
    return `\`${job.name}\` belongs to <@${job.created_by}> — only they (or a developer) can view its details. \`schedule list --all\` shows names and schedules.`;
  }
  const runs = getRecentRuns(job.id);
  const runLines = runs.length
    ? runs.map((r) => `• ${fmtTime(r.started_at)} — ${r.status}${r.error ? `: ${r.error.slice(0, 120)}` : ""}`)
    : ["• (no runs yet)"];
  return [
    `*\`${job.name}\`* — ${job.kind} \`${job.cron ?? ""}\` (${job.timezone}) → <#${job.channel_id}>`,
    `Owner: <@${job.created_by}> · ${job.enabled ? "enabled" : "paused"} · probation left: ${job.probation_remaining}`,
    `Next run: ${job.next_run_at ? fmtTime(job.next_run_at) : "—"}`,
    `Prompt: ${job.prompt.length > 400 ? job.prompt.slice(0, 400) + "…" : job.prompt}`,
    renderCost(job),
    "",
    "*Recent runs*",
    ...runLines,
  ].join("\n");
}

function renderCost(job: JobRow): string {
  const usage = getJobCost(job);
  if (!usage.totalTurns) return "No model turns recorded yet.";
  const tokens = formatTokensAndCost(usage.totals);
  const count = `${usage.totalTurns} model turn${usage.totalTurns === 1 ? "" : "s"}`;
  return [tokens ? `${count} · ${tokens}` : count, formatRuntimeCosts(usage.runtimeCosts)].join("\n");
}

function unknownJob(name: string): string {
  return `No job named \`${name.trim()}\`. \`schedule list\` to see what exists.`;
}

function fmtTime(unixSeconds: number): string {
  // Slack renders this in each viewer's local timezone.
  return `<!date^${unixSeconds}^{date_short_pretty} {time}|${new Date(unixSeconds * 1000).toISOString()}>`;
}

export type { JobRow };
