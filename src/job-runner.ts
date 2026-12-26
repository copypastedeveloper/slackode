import { mkdirSync, rmSync, existsSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import type { WebClient } from "@slack/web-api";
import { getEffectiveTools, resolveJobAgent } from "./sessions.js";
import { createSession } from "./opencode.js";
import { askQuestion, abortSessionServerSide } from "./agents/client.js";
import { formatResponse } from "./utils/formatting.js";
import { isConversationMember } from "./utils/slack-context.js";
import { forDelivery } from "./surfaces/slack-delivery.js";
import { Action } from "./constants.js";
import { runtimeFor, newHarnessSession } from "./agents/runtime.js";
import { resolveRepoForChannel } from "./repo-manager.js";
import {
  type JobRow,
  startRun, finishRun, recordJobOutcome, decrementProbation, getLastSnapshot,
  claimJobReview, pendingJobReview, getJobById, type ReviewAction, type JobRunRow,
  type RunStatus,
} from "./db/jobs.js";

const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS) || 15 * 60 * 1000;
const SCRATCH_BASE = "/tmp/jobs";
export const JOB_ACCESS_ERROR = "I couldn't verify that the job owner belongs to the destination conversation. Check membership and the bot's read permissions.";

export interface RunOutcome {
  status: RunStatus;
  error?: string;
}

/**
 * Execute one job as an unattended agent session on the shared Q&A server,
 * post the result to the job's channel (or the owner's DM during probation),
 * and record the run. Never throws — all failures land in the run record and
 * a DM to the owner.
 */
export async function runJob(job: JobRow, client: WebClient, opts: { manual?: boolean } = {}): Promise<RunOutcome> {
  if (job.owner_pending || getJobById(job.id)?.revision !== job.revision) return { status: "skipped" };
  const probation = job.probation_remaining > 0 && !opts.manual;
  const runId = startRun(job.id, probation ? job.revision : undefined);
  const scratchDir = `${SCRATCH_BASE}/${runId}`;
  console.log(`[jobs] run ${runId} start: ${job.name}${opts.manual ? " (manual)" : ""}`);

  // The target controls repository and MCP access, even when the output goes
  // to a review DM. Recheck both membership and the job after each long wait.
  async function stillAuthorized() {
    const member = await isConversationMember(client, job.channel_id, job.created_by);
    if (getJobById(job.id)?.revision !== job.revision) {
      finishRun(runId, "skipped");
      return false;
    }
    if (!member) throw new Error(JOB_ACCESS_ERROR);
    return true;
  }

  try {
    if (!await stillAuthorized()) return { status: "skipped" };
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

    // No directory override: sessions against a fresh non-git dir hang opencode
    // (observed on 1.15.13). The session runs from the repo checkout like all
    // others; the prompt directs file output to the scratch dir, which the job
    // agent's external_directory permission covers.
    const harness = runtimeFor(job.channel_id) === "harness";
    const sessionId = harness
      ? newHarnessSession("job", job.channel_id, runId)
      : await createSession(`job: ${job.name}`);
    const prevSnapshot = getLastSnapshot(job.id);

    const question = buildRunPrompt(job, scratchDir, prevSnapshot);

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      // The client-side abort only abandons our SSE stream — without a
      // server-side abort the agent keeps running on the shared server
      // (observed in prod: a hung watcher left a live session per run).
      void abortSessionServerSide(sessionId);
    }, JOB_TIMEOUT_MS);
    let text: string;
    try {
      // Jobs inherit the MCP tool access of the Slack channel they post to.
      const agent = resolveJobAgent(getEffectiveTools("slack", job.channel_id));
      const result = await askQuestion({
        sessionId,
        mode: "job",
        question,
        isNewSession: true,
        agent,
        ...(harness ? { repo: resolveRepoForChannel(job.channel_id), scratchDir,
          budget: { deadlineAt: Date.now() + JOB_TIMEOUT_MS } } : {}),
        abortSignal: controller.signal,
        analytics: {
          userId: `job::${job.name}`,
          channelId: job.channel_id,
        },
      });
      if (result.failed) {
        // The canned apology is not job output — surface the failure instead of posting it.
        throw new Error(`Session produced no output: ${result.text}`);
      }
      text = result.text;
    } finally {
      clearTimeout(timeout);
    }

    // An edit, pause or deletion during inference supersedes this output.
    if (!await stillAuthorized()) return { status: "skipped" };
    const { post, snapshotJson, uploads, noPost } = parseRunOutput(text);

    // Watchers may decide there's nothing worth saying — that's success, not failure.
    if (noPost) {
      if (job.kind !== "watcher") {
        throw new Error("Job declined to post (NO_POST) but is not a watcher.");
      }
      finishRun(runId, "quiet", { snapshotJson });
      recordJobOutcome(job, "quiet");
      console.log(`[jobs] run ${runId} quiet: ${job.name}`);
      // During review, a quiet run would leave the owner waiting on a DM that
      // never comes — surface it with the same approval buttons.
      if (probation) {
        const dm = await openOwnerDm(client, job.created_by);
        await client.chat.postMessage({
          channel: dm,
          text: `:eyes: Review run of watcher \`${job.name}\` completed *quietly* — nothing warranted attention (that's its normal behavior). Approve it to start watching for real, or tell me what to change.${snapshotJson ? `\nWhat it observed: \`${snapshotJson.slice(0, 300)}\`` : ""}`,
          blocks: undefined,
        });
        await client.chat.postMessage({
          channel: dm,
          text: `Approve watcher \`${job.name}\`?`,
          blocks: [
            {
              type: "actions",
              elements: [
                { type: "button", style: "primary", text: { type: "plain_text", text: "Approve & watch" }, action_id: Action.JOB_POST, value: runId },
                { type: "button", text: { type: "plain_text", text: "Needs work" }, action_id: Action.JOB_NEEDS_WORK, value: runId },
                { type: "button", style: "danger", text: { type: "plain_text", text: "Pause job" }, action_id: Action.JOB_PAUSE, value: runId },
              ],
            },
          ],
        });
      }
      return { status: "quiet" };
    }
    if (!post.trim()) {
      throw new Error("Job produced no postable output.");
    }

    const target = probation ? await openOwnerDm(client, job.created_by) : job.channel_id;
    const threadTs = probation ? undefined : job.thread_ts ?? undefined;

    let parentTs: string | undefined;
    if (probation) {
      const header = await client.chat.postMessage({
        channel: target,
        text:
          `:eyes: *Here's a run of \`${job.name}\` for your review* — once you approve, it posts to <#${job.channel_id}> on its schedule (${job.cron ?? "one-time"}).`,
      });
      parentTs = header.ts;
    }

    parentTs = await postFormatted(forDelivery(client), target, post, probation ? parentTs : threadTs) ?? parentTs;

    // Uploads are best-effort: a missing file or Slack scope must not kill the
    // run — the text content already posted, and the review buttons must follow.
    const uploadFileIds: string[] = [];
    let uploadFailures = 0;
    for (const filePath of uploads) {
      if (harness && existsSync(filePath) &&
          (!realpathSync(filePath).startsWith(realpathSync(scratchDir) + sep) || !statSync(filePath).isFile())) {
        uploadFailures++;
        continue;
      }
      if (!existsSync(filePath)) {
        console.warn(`[jobs] ${job.name}: upload path does not exist, skipping: ${filePath}`);
        continue;
      }
      const filename = filePath.split("/").pop() ?? "upload";
      try {
        const res = parentTs
          ? await client.files.uploadV2({ channel_id: target, thread_ts: parentTs, file: filePath, filename })
          : await client.files.uploadV2({ channel_id: target, file: filePath, filename });
        uploadFileIds.push(...extractFileIds(res));
      } catch (err) {
        uploadFailures++;
        console.error(`[jobs] ${job.name}: upload failed for ${filename}:`, err);
      }
    }
    if (uploadFailures > 0) {
      await client.chat.postMessage({
        channel: target,
        ...(parentTs ? { thread_ts: parentTs } : {}),
        text: `:warning: ${uploadFailures} attachment${uploadFailures === 1 ? "" : "s"} could not be uploaded (check the bot's \`files:write\` scope).`,
      }).catch(() => {});
    }

    // Persist the draft before making a clickable action visible.
    finishRun(runId, "ok", { postedTs: parentTs, snapshotJson, postMarkdown: post, uploadFileIds });
    recordJobOutcome(job, "ok");
    if (probation) {
      await client.chat.postMessage({
        channel: target,
        text: `Review this run of \`${job.name}\`. *Approve* activates it (no post now — it posts to <#${job.channel_id}> on its schedule); *Approve & post* also publishes this draft now.`,
        blocks: [
          {
            type: "actions",
            elements: [
              { type: "button", style: "primary", text: { type: "plain_text", text: "Approve" }, action_id: Action.JOB_APPROVE, value: runId },
              { type: "button", text: { type: "plain_text", text: "Approve & post" }, action_id: Action.JOB_POST, value: runId },
              { type: "button", text: { type: "plain_text", text: "Needs work" }, action_id: Action.JOB_NEEDS_WORK, value: runId },
              { type: "button", style: "danger", text: { type: "plain_text", text: "Pause job" }, action_id: Action.JOB_PAUSE, value: runId },
            ],
          },
        ],
      });
    }

    console.log(`[jobs] run ${runId} ok: ${job.name}`);
    return { status: "ok" };
  } catch (err) {
    const aborted = err instanceof Error && err.message === "Session aborted";
    const status: RunStatus = aborted ? "timeout" : "error";
    const message = aborted
      ? `Timed out after ${Math.round(JOB_TIMEOUT_MS / 60000)} minutes.`
      : err instanceof Error ? err.message : String(err);

    finishRun(runId, status, { error: message });
    recordJobOutcome(job, status);
    console.error(`[jobs] run ${runId} ${status}: ${job.name}:`, message);
    await notifyOwnerOfFailure(client, job, message).catch((dmErr) =>
      console.error(`[jobs] failed to DM owner for ${job.name}:`, dmErr),
    );
    return { status, error: message };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function buildRunPrompt(job: JobRow, scratchDir: string, prevSnapshot?: string): string {
  const watcher = job.kind === "watcher";
  return [
    `You are running the scheduled ${watcher ? "watcher" : "job"} "${job.name}" unattended. There is no human in this conversation — never ask questions; complete the task with what you have.`,
    `Write any output files to ${scratchDir} (it is the only writable location).`,
    prevSnapshot
      ? `Snapshot from the previous run, for comparison — ${watcher ? "only raise things that are NEW or have meaningfully changed since it" : "mention meaningful changes"}:\n\`\`\`json\n${prevSnapshot}\n\`\`\``
      : "This is the first run; there is no previous snapshot.",
    `Task:\n${job.prompt}`,
    [
      "Put the Slack message inside a fenced block tagged `post`. ONLY the contents of that block are posted to Slack — any text outside it (your progress notes or narration like 'Now composing the post:') is discarded, so you may think out loud freely outside the block. Do not put a label, heading, or preamble INSIDE the block; its first line is the first line people see in Slack.",
      "Format exactly like this:\n```post\nYour Slack message here, in markdown.\n```",
      "Tables render as native Slack tables only when standalone: blank line before and after, never inside a list item.",
      watcher
        ? "Include the `post` block only if something warrants attention. If nothing does, write the single word NO_POST with no post block — silence is the expected outcome most runs."
        : "Always include the `post` block.",
      `${watcher ? "Always include" : "Optionally include"} a fenced block tagged \`snapshot\` containing compact JSON summarizing what you observed this run (used for comparison next run${watcher ? ", including on NO_POST runs — it is how you avoid re-raising the same finding" : ""}).`,
      "Optionally, a fenced block tagged `uploads` listing absolute paths of files to upload, one per line — only files that add value beyond the message itself (charts, images, data extracts). Never attach a copy of the message text or the snapshot.",
    ].join("\n"),
  ].join("\n\n");
}

/** Split the agent's response into the postable message, snapshot JSON, and upload paths. */
export function parseRunOutput(text: string): { post: string; snapshotJson?: string; uploads: string[]; noPost: boolean } {
  let rest = text;
  let snapshotJson: string | undefined;
  const uploads: string[] = [];

  const snapshotMatch = rest.match(/```snapshot\s*\n([\s\S]*?)```/);
  if (snapshotMatch) {
    const raw = snapshotMatch[1].trim();
    try {
      JSON.parse(raw);
      snapshotJson = raw;
    } catch {
      console.warn("[jobs] snapshot block was not valid JSON — discarding");
    }
    rest = rest.replace(snapshotMatch[0], "");
  }

  const uploadsMatch = rest.match(/```uploads\s*\n([\s\S]*?)```/);
  if (uploadsMatch) {
    for (const line of uploadsMatch[1].split("\n")) {
      const p = line.trim();
      if (p.startsWith("/")) uploads.push(p);
    }
    rest = rest.replace(uploadsMatch[0], "");
  }

  const isNoPost = (s: string) =>
    // Tolerate markdown wrapping (**NO_POST**, `NO_POST`) — stripping those chars
    // also strips the underscore, hence NO_?POST.
    /^NO_?POST\.?$/i.test(s.replace(/[*_`]/g, "").trim());

  // Preferred contract: the message lives in a fenced `post` block; everything
  // outside it (progress narration) is discarded. (snapshot/uploads already
  // removed, so the last ``` closes the post block — tolerant of a post that
  // contains its own code fences.)
  const postMatch = rest.match(/```post\s*\n([\s\S]*)```/);
  if (postMatch) {
    const post = postMatch[1].trim();
    const noPost = isNoPost(post);
    return { post: noPost ? "" : post, snapshotJson, uploads, noPost };
  }

  // Fallback (agent didn't fence the post): treat the remaining text as the
  // post, stripping a leading contract-artifact label line.
  const trimmed = rest.trim().replace(/^(?:\*\*|__)?(?:the )?(?:slack )?(?:message|post)(?: to post)?:?(?:\*\*|__)?\s*:?\s*\n+/i, "").trim();
  return { post: trimmed, snapshotJson, uploads, noPost: isNoPost(trimmed) };
}

/** Post markdown via the shared formatter; returns the ts of the first message. */
async function postFormatted(
  client: WebClient, channel: string, markdown: string, threadTs?: string,
): Promise<string | undefined> {
  let firstTs: string | undefined;
  for (const payload of formatResponse(markdown)) {
    const res = await client.chat.postMessage({
      channel,
      thread_ts: threadTs ?? firstTs,
      text: payload.text,
      blocks: payload.blocks,
    });
    if (res.ok === false || !res.ts) throw new Error("Slack did not confirm the scheduled post.");
    firstTs ??= res.ts;
  }
  return firstTs;
}

async function openOwnerDm(client: WebClient, userId: string): Promise<string> {
  const res = await client.conversations.open({ users: userId });
  const id = res.channel?.id;
  if (!id) throw new Error(`Could not open DM with job owner ${userId}`);
  return id;
}

/** Pull file IDs out of a files.uploadV2 response (shape varies by web-api version). */
function extractFileIds(res: unknown): string[] {
  const ids: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (typeof obj.id === "string" && obj.id.startsWith("F")) ids.push(obj.id);
      if (obj.files) visit(obj.files);
    }
  };
  visit((res as { files?: unknown })?.files);
  return [...new Set(ids)];
}

// ── Probation button actions ──

async function publishReviewedDraft(job: JobRow, run: JobRunRow, client: WebClient): Promise<void> {
  const parentTs = await postFormatted(client, job.channel_id, run.post_markdown!, job.thread_ts ?? undefined);

  // Re-share uploaded files via their permalinks (the original scratch files are gone).
  const fileIds: string[] = run.upload_file_ids ? JSON.parse(run.upload_file_ids) : [];
  const permalinks: string[] = [];
  for (const id of fileIds) {
    try {
      const info = await client.files.info({ file: id });
      if (info.file?.permalink) permalinks.push(`<${info.file.permalink}|${info.file.name ?? "attachment"}>`);
    } catch (err) {
      console.warn(`[jobs] files.info failed for ${id}:`, err);
    }
  }
  if (permalinks.length > 0) {
    await client.chat.postMessage({
      channel: job.channel_id,
      ...(parentTs ? { thread_ts: parentTs } : {}),
      text: permalinks.join("\n"),
      unfurl_links: true,
      unfurl_media: true,
    });
  }
}

/** Ignore stale or repeated actions so they cannot overwrite the winning Slack message. */
export async function reviewJobRun(
  action: ReviewAction, runId: string, userId: string, client: WebClient,
): Promise<string | undefined> {
  if (action === Action.JOB_APPROVE || action === Action.JOB_POST) {
    const pending = pendingJobReview(runId, userId);
    if (!pending) return;
    if (!await isConversationMember(client, pending.job.channel_id, userId)) {
      if (!pendingJobReview(runId, userId)) return;
      return JOB_ACCESS_ERROR;
    }
  }
  const claim = claimJobReview(runId, userId, action);
  if (!claim) return;
  const { job, run, claimedRevision } = claim;
  if (action === Action.JOB_PAUSE) {
    return `:double_vertical_bar: Paused \`${job.name}\`. \`schedule resume ${job.name}\` to re-enable it.`;
  }
  if (action === Action.JOB_NEEDS_WORK) {
    return (
      `:pencil2: *What should change about \`${job.name}\`?*\n` +
      `Reply *in this thread* describing the changes — schedule, content, formatting, target channel, anything — ` +
      `and I'll update the job and send you a fresh run to review.`
    );
  }

  const left = job.probation_remaining - 1;
  const next = left > 0
    ? `${left} more review${left === 1 ? "" : "s"} needed before automatic posting.`
    : job.kind === "watcher"
      ? `It will post to <#${job.channel_id}> when something warrants attention.`
      : job.kind === "oneshot" ? "This was a one-time job." : `It will post to <#${job.channel_id}> on its schedule.`;
  if (action === Action.JOB_APPROVE || run.status === "quiet") {
    return `:white_check_mark: Approved \`${job.name}\`. Nothing posted now. ${next}`;
  }
  try {
    await publishReviewedDraft(job, run, forDelivery(client));
  } catch {
    // An ambiguous transport error can follow a successful post. Never replay it.
    return `:warning: I couldn't confirm delivery. Check <#${job.channel_id}> before trying again. This review did not activate \`${job.name}\`.`;
  }
  if (!decrementProbation(job.id, claimedRevision)) {
    return `:warning: Posted the reviewed draft to <#${job.channel_id}>. The job changed during delivery, so this approval didn't apply to the new version.`;
  }
  return `:white_check_mark: Posted to <#${job.channel_id}> and approved \`${job.name}\`. ${next}`;
}

async function notifyOwnerOfFailure(client: WebClient, job: JobRow, message: string): Promise<void> {
  const dm = await openOwnerDm(client, job.created_by);
  await client.chat.postMessage({
    channel: dm,
    text:
      `:warning: Scheduled job \`${job.name}\` failed: ${message}\n` +
      `Use \`schedule run ${job.name}\` to retry or \`schedule pause ${job.name}\` to stop it.`,
  });
}
