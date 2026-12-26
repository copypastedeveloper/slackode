// ── Slack action IDs (must match between button definitions and action handlers) ──

export const Action = {
  CODING_STATUS: "coding_status",
  CODING_PR: "coding_pr",
  CODING_DONE: "coding_done",
  CODING_CANCEL: "coding_cancel",
  CODING_APPROVE: "coding_approve",
  CODING_REVISE: "coding_revise",
  /** Prefix for agent selection buttons: select_agent_0, select_agent_1, etc. */
  SELECT_AGENT_PREFIX: "select_agent_",
  /** Prefix for repo selection buttons: select_repo_0, select_repo_1, etc. */
  SELECT_REPO_PREFIX: "select_repo_",
  GITHUB_CONNECT: "github_connect",
  OAUTH_COMPLETE: "oauth_complete",
  /** Open the per-server tool-allowlist modal. value = tool name. */
  TOOL_CONFIGURE: "tool_configure",
  /** Retry loading the tool list inside the configure modal. value = tool name. */
  TOOL_CONFIGURE_RETRY: "tool_configure_retry",
  JOB_POST: "job_post",
  /** Approve/activate the job without publishing the reviewed draft to the channel. */
  JOB_APPROVE: "job_approve",
  JOB_NEEDS_WORK: "job_needs_work",
  JOB_PAUSE: "job_pause",
  /** Long-running Q&A turn: keep waiting past the soft check. value = run key. */
  RUN_KEEP_WAITING: "run_keep_waiting",
  /** Long-running Q&A turn: stop the run. value = run key. */
  RUN_STOP: "run_stop",
} as const;

// ── Long-running Q&A turn control ──

/** Hard wall-clock cap per Q&A turn before the best-effort wrap-up kicks in. */
export const TURN_HARD_CAP_MS = 10 * 60 * 1000;

/** After this long, ask the user whether to keep waiting. */
export const TURN_SLOW_CHECK_MS = 5 * 60 * 1000;

/** Each "keep waiting" click extends the deadline by this much. */
export const TURN_EXTENSION_MS = 10 * 60 * 1000;

// ── Scheduled-job limits (apply to everyone, including developers) ──

/** Max enabled jobs per creator. */
export const MAX_ACTIVE_JOBS_PER_USER = 5;

/** No job may fire more often than this. */
export const MIN_JOB_INTERVAL_MINUTES = 15;

/**
 * Review runs before a job posts publicly. Creation (and any edit) triggers an
 * immediate run delivered to the owner's DM with approve/modify buttons; one
 * approval takes the job live.
 */
export const PROBATION_RUNS = 1;

/** Keep coding selectors readable on mobile. Further choices use additional rows. */
export const CODING_CHOICES_PER_ROW = 5;

// ── Slack block ID prefixes ──

export const BlockPrefix = {
  CODING_PR: "coding_pr_",
  CODING_PLAN: "coding_plan_",
  AGENT_SELECT: "agent_select_",
  REPO_SELECT: "repo_select_",
  GITHUB_CONNECT: "github_connect_",
} as const;

export const GITHUB_CONNECT_MODAL_CALLBACK = "github_connect_modal";
export const OAUTH_COMPLETE_MODAL_CALLBACK = "oauth_complete_modal";

// ── Paths that should never be committed from coding worktrees ──

export const BOT_MANAGED_PATHS = [".opencode", ".claude", ".agents", "opencode.json"] as const;

// ── Agent names considered internal (filtered out of agent selection) ──

export const INTERNAL_AGENT_NAMES = new Set([
  "plan", "general", "explore", "code", "build", "context",
  "summarizer", "compaction", "title", "summary", "enrich",
]);

export const INTERNAL_AGENT_PREFIX = "build-";
