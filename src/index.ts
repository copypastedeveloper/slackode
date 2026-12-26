import bolt from "@slack/bolt";
const { App } = bolt;
import { initOpencode } from "./opencode.js";
import { abortSessionServerSide } from "./agents/client.js";
import { needsOpenCode, runtimeFor } from "./agents/runtime.js";
import { closeBuiltins } from "./agents/mcp.js";
import { stopHarness } from "./agents/harness.js";
import { recoverCodingCommands } from "./agents/coding-sandbox.js";
import { startHistorySnapshots } from "./agents/history.js";
import { startSlackReplyRecovery } from "./surfaces/slack-delivery.js";
import { matchesSlackControl, slackIdentity } from "./db/slack-threads.js";
import { getRun, stopRun } from "./run-registry.js";
import { closeDb, seedToolsFromFile, bootstrapAdmins } from "./sessions.js";
import { writeOpencodeConfig } from "./opencode-config.js";
import { setRepoDir, startServer, stopServer } from "./opencode-server.js";
import { initRepos, generateContextForAllRepos } from "./repo-manager.js";
import {
  startSessionReaper, destroyAllCodingSessions, cleanupOrphanedSessions,
} from "./coding-session.js";
import { startPeriodicTokenRefresh, stopPeriodicTokenRefresh } from "./mcp/oauth-refresh.js";
import { startPeriodicGDocsSync, stopPeriodicGDocsSync } from "./gdocs-sync.js";
import {
  restoreOpencodeDb, startPeriodicOpencodeDbSnapshot, stopPeriodicOpencodeDbSnapshot, finalSnapshotOpencodeDb,
} from "./opencode-db-sync.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { approveProbationRun, approveProbationRunNoPost, rejectProbationRun, pauseJobFromRun } from "./job-runner.js";
import { handleMention } from "./handlers/mention.js";
import { handleDm } from "./handlers/dm.js";
import { registerCodingActions } from "./handlers/coding-actions.js";
import { resumeCodingAfterPATConnect } from "./handlers/coding-handler.js";
import { validateAndStoreGithubPAT } from "./handlers/github-commands.js";
import { Action, GITHUB_CONNECT_MODAL_CALLBACK, TURN_EXTENSION_MS } from "./constants.js";
import { registerToolActions } from "./handlers/tool-actions.js";
import { readLinearConfig } from "./surfaces/linear/config.js";
import { startLinearSurface, type LinearSurfaceHandle } from "./surfaces/linear/index.js";

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN;
const OPENCODE_URL = process.env.OPENCODE_URL ?? "http://127.0.0.1:4096";
const REPO_DIR = process.env.REPO_DIR ?? "/app/repo";
const TOOLS_SEED_PATH = process.env.TOOLS_SEED_PATH ?? "/app/tools.json";
const CONTEXT_GEN_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

if (!SLACK_BOT_TOKEN) {
  throw new Error("SLACK_BOT_TOKEN environment variable is required");
}
if (!SLACK_APP_TOKEN) {
  throw new Error("SLACK_APP_TOKEN environment variable is required");
}

// Initialize Bolt app with Socket Mode
const app = new App({
  token: SLACK_BOT_TOKEN,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
});

// Register event handlers
app.event("app_mention", handleMention);
app.event("message", handleDm);
registerCodingActions(app);
registerToolActions(app);

// Scheduled-job probation buttons. These live in the job owner's DM, so the
// clicker is the owner by construction; we replace the button message with the
// outcome so a decision can't be applied twice.
function registerProbationAction(actionId: string, handle: (runId: string) => Promise<string> | string): void {
  app.action(actionId, async ({ action, ack, body, client }) => {
    await ack();
    const runId = (action as { value: string }).value;
    const channel = (body as { channel?: { id: string } }).channel?.id;
    const messageTs = (body as { message?: { ts: string } }).message?.ts;
    const outcome = await handle(runId);
    if (channel && messageTs) {
      await client.chat.update({ channel, ts: messageTs, text: outcome, blocks: [] });
    } else if (channel) {
      await client.chat.postMessage({ channel, text: outcome });
    }
  });
}
// Long-running Q&A turn controls ("still working — keep going?").
// Value identifies the installation, channel and placeholder in the run registry.
app.action(Action.RUN_STOP, async ({ action, ack, body, client, context }) => {
  await ack();
  const runKey = (action as { value: string }).value;
  const channel = (body as { channel?: { id: string } }).channel?.id;
  const messageTs = (body as { message?: { ts: string } }).message?.ts;
  if (!matchesSlackControl(runKey, channel, await slackIdentity(client, context.teamId, context.botUserId))) return;
  const run = stopRun(runKey, abortSessionServerSide);
  if (!run) {
    if (channel && messageTs) {
      await client.chat.update({ channel, ts: messageTs, text: "_That run already finished._", blocks: [] }).catch(() => {});
    }
    return;
  }
  await run.serverAbort;
  if (channel && messageTs) {
    await client.chat.update({ channel, ts: messageTs, text: "_Stopping..._", blocks: [] }).catch(() => {});
  }
});

app.action(Action.RUN_KEEP_WAITING, async ({ action, ack, body, client, context }) => {
  await ack();
  const runKey = (action as { value: string }).value;
  const channel = (body as { channel?: { id: string } }).channel?.id;
  const messageTs = (body as { message?: { ts: string } }).message?.ts;
  if (!matchesSlackControl(runKey, channel, await slackIdentity(client, context.teamId, context.botUserId))) return;
  const run = getRun(runKey);
  if (!run) {
    if (channel && messageTs) {
      await client.chat.update({ channel, ts: messageTs, text: "_That run already finished._", blocks: [] }).catch(() => {});
    }
    return;
  }
  run.extensions++;
  run.budget.deadlineAt = Date.now() + TURN_EXTENSION_MS;
  if (channel && messageTs) {
    await client.chat.update({
      channel,
      ts: messageTs,
      text: `_:+1: Keeping at it — up to ${Math.round(TURN_EXTENSION_MS / 60_000)} more minutes._`,
      blocks: [],
    }).catch(() => {});
  }
});

registerProbationAction(Action.JOB_POST, (runId) => approveProbationRun(runId, app.client));
registerProbationAction(Action.JOB_APPROVE, (runId) => approveProbationRunNoPost(runId));
registerProbationAction(Action.JOB_NEEDS_WORK, rejectProbationRun);
registerProbationAction(Action.JOB_PAUSE, pauseJobFromRun);

// GitHub Connect button → open modal
app.action(Action.GITHUB_CONNECT, async ({ action, ack, body, client }) => {
  await ack();
  const { threadTs, channelId } = JSON.parse((action as { value: string }).value);
  const triggerId = (body as { trigger_id?: string }).trigger_id;
  if (!triggerId) return;

  await client.views.open({
    trigger_id: triggerId,
    view: {
      type: "modal",
      callback_id: GITHUB_CONNECT_MODAL_CALLBACK,
      private_metadata: JSON.stringify({ threadTs, channelId }),
      title: { type: "plain_text", text: "Connect GitHub" },
      submit: { type: "plain_text", text: "Connect" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "Enter a GitHub Personal Access Token with `repo` scope.\n" +
              "Create one at <https://github.com/settings/tokens>.",
          },
        },
        {
          type: "input",
          block_id: "pat_block",
          label: { type: "plain_text", text: "Personal Access Token" },
          element: {
            type: "plain_text_input",
            action_id: "pat_input",
            placeholder: { type: "plain_text", text: "ghp_... or github_pat_..." },
          },
        },
      ],
    },
  });
});

// GitHub Connect modal submission
app.view(GITHUB_CONNECT_MODAL_CALLBACK, async ({ ack, view, body, client }) => {
  const pat = view.state.values.pat_block.pat_input.value?.trim();
  const userId = body.user.id;
  const { threadTs, channelId } = JSON.parse(view.private_metadata);

  if (!pat) {
    await ack({
      response_action: "errors",
      errors: { pat_block: "Please enter a token." },
    });
    return;
  }

  try {
    const info = await validateAndStoreGithubPAT(userId, pat);
    await ack();

    // Post confirmation in thread
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: `GitHub connected! Commits and PRs will be attributed to *${info.name}* (${info.username}, ${info.email}).`,
    });

    // Resume the pending coding session
    await resumeCodingAfterPATConnect(threadTs, channelId, userId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await ack({
      response_action: "errors",
      errors: { pat_block: msg },
    });
  }
});

/**
 * Run context generation for all repos, logging errors but never crashing the bot.
 */
async function runContextGeneration(): Promise<void> {
  try {
    await generateContextForAllRepos();
  } catch (error) {
    console.error("[context-gen] Failed:", error);
  }
}

let linearSurface: LinearSurfaceHandle | null = null;
let servingOpenCode = false;
let reaperInterval: NodeJS.Timeout | undefined;
let contextTimer: NodeJS.Timeout | undefined;
let historySnapshots: Awaited<ReturnType<typeof startHistorySnapshots>>;
let stopReplyRecovery: ReturnType<typeof startSlackReplyRecovery> | undefined;

// Start the app
async function start(): Promise<void> {
  historySnapshots = await startHistorySnapshots();
  // 0. Linear webhook listener (optional). Started first so load balancer
  //    health checks pass while OpenCode boots; events wait until it's ready.
  const linearConfig = readLinearConfig();
  if (linearConfig) {
    linearSurface = await startLinearSurface(linearConfig);
  }

  // 1a. Seed tools from tools.json on first boot (getDb() is called lazily inside)
  seedToolsFromFile(TOOLS_SEED_PATH);

  // 1b. Bootstrap admin users from env
  const adminUsersEnv = process.env.ADMIN_USERS;
  if (adminUsersEnv) {
    const adminIds = adminUsersEnv.split(",").map(s => s.trim()).filter(Boolean);
    bootstrapAdmins(adminIds);
    console.log(`[permissions] Bootstrapped ${adminIds.length} admin(s) from ADMIN_USERS`);
  }

  // Legacy mappings always keep their original provider and snapshot path.
  if (needsOpenCode()) {
    setRepoDir(REPO_DIR);
    await writeOpencodeConfig(REPO_DIR);
    restoreOpencodeDb();
    await startServer();
    initOpencode(OPENCODE_URL);
    servingOpenCode = true;
    startPeriodicOpencodeDbSnapshot();
  }

  // 3b. Start periodic OAuth token refresh
  startPeriodicTokenRefresh();

  // 3c. Start periodic Google Docs sync (if service account configured)
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    startPeriodicGDocsSync();
  }

  // 5. Initialize repo manager (seeds default repo from env if needed)
  await initRepos();

  // 6. Clean up any orphaned coding sessions from a prior crash
  await recoverCodingCommands();
  cleanupOrphanedSessions();

  // 6b. OpenCode and repos are up: let queued Linear events through
  linearSurface?.markReady();

  // Capture interrupted deliveries before accepting new Slack turns.
  stopReplyRecovery = startSlackReplyRecovery(app.client);
  // 7. Start Slack bot
  await app.start();
  console.log(`Slack bot is running (default runtime: ${runtimeFor()}, OpenCode: ${servingOpenCode})`);

  // 8. Start coding session idle reaper (every 5 min)
  reaperInterval = startSessionReaper();

  // 9. Start the scheduled-jobs tick (needs app.client for posting)
  startScheduler(app.client);

  // Generate context files after a delay so startup Q&A isn't rate-limited
  const CONTEXT_GEN_STARTUP_DELAY_MS = 5 * 60 * 1000; // 5 minutes
  contextTimer = setTimeout(() => {
    void runContextGeneration();
    // Regenerate context every hour after the first run
    contextTimer = setInterval(runContextGeneration, CONTEXT_GEN_INTERVAL_MS);
  }, CONTEXT_GEN_STARTUP_DELAY_MS);
}

// Graceful shutdown
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    console.log(`[shutdown] ${signal} ignored — already shutting down`);
    return;
  }
  shuttingDown = true;
  clearInterval(reaperInterval);
  clearTimeout(contextTimer);
  const drainingReplies = stopReplyRecovery?.();
  await stopHarness();
  await closeBuiltins();
  console.log(`[shutdown] start (signal=${signal})`);
  try { await linearSurface?.close(); } catch (e) { console.warn("[shutdown] linearSurface.close:", e); }
  try { stopScheduler(); } catch (e) { console.warn("[shutdown] stopScheduler:", e); }
  try { stopPeriodicTokenRefresh(); } catch (e) { console.warn("[shutdown] stopPeriodicTokenRefresh:", e); }
  try { stopPeriodicGDocsSync(); } catch (e) { console.warn("[shutdown] stopPeriodicGDocsSync:", e); }
  try { stopPeriodicOpencodeDbSnapshot(); } catch (e) { console.warn("[shutdown] stopPeriodicOpencodeDbSnapshot:", e); }
  try { await destroyAllCodingSessions(); } catch (e) { console.warn("[shutdown] destroyAllCodingSessions:", e); }
  if (servingOpenCode) {
    try { await stopServer(); } catch (e) { console.warn("[shutdown] stopServer:", e); }
    try { await finalSnapshotOpencodeDb(); } catch (e) { console.warn("[shutdown] finalSnapshotOpencodeDb:", e); }
  }
  try { await historySnapshots?.stop(); } catch (e) { console.error("[shutdown] Harness snapshot failed", e); }
  await drainingReplies;
  try { closeDb(); } catch (e) { console.warn("[shutdown] closeDb:", e); }
  console.log("[shutdown] done — exiting");
  process.exit(0);
}

process.on("SIGINT", () => { shutdown("SIGINT"); });
process.on("SIGTERM", () => { shutdown("SIGTERM"); });

start().catch((error) => {
  console.error("Failed to start:", error);
  closeDb();
  process.exit(1);
});
