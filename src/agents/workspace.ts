import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { CONTEXT_FILE_NAMES } from "../context-gen.js";
import { getCodingSession, SessionStatus } from "../db/coding.js";
import { getRepo } from "../db/repos.js";
import type { AskQuestionOpts, Mode } from "./client.js";
import { hasCodingDraft } from "./coding-drafts.js";
import type { CodingCommand } from "./coding-sandbox.js";
import { bashTool, exclusions, runCommand } from "./commands.js";
import { gitTool, hasGit, queryGit } from "./git.js";
import { allowsSkill, repoAgents, skillCatalog } from "./guidance.js";
import type { connectTools, ToolDefinition } from "./mcp.js";
import { bindingFor, type Binding } from "./runtime.js";

/** Keep the authorized set fixed for one turn. Check live grants before using a checkout. */
export function resolveWorkspace(opts: AskQuestionOpts, binding: Binding, mode: Mode) {
  const { sessionId, scratchDir } = opts;
  let repo = opts.repo;
  const shared = mode === "qa" || mode === "job";
  const codingTurn = mode === "planning" || mode === "code";
  const codingRepo = codingTurn && repo ? getRepo(repo.name) : undefined;
  const checkouts = new Map<string, { dir: string; url: string }>();
  const isDirectory = (dir: string) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  function eligible(r: { name: string; dir: string }) {
    const current = getRepo(r.name);
    if (!current?.enabled || current.dir !== r.dir || (r.name !== repo?.name && !isDirectory(r.dir))) return false;
    checkouts.set(r.name, { dir: current.dir, url: current.url });
    return true;
  }
  if (shared && repo && !eligible(repo)) throw new Error("Repository unavailable for this turn");

  // Never resolve model-supplied names against the full registry. A new
  // registration or a URL change in the same directory requires a new turn.
  function checkout(name: unknown) {
    if (typeof name !== "string") throw new Error("Invalid checkout");
    const expected = checkouts.get(name);
    if (!expected) throw new Error("Unknown checkout");
    const current = getRepo(name);
    if (!current?.enabled || current.dir !== expected.dir || current.url !== expected.url ||
        (name !== repo?.name && !isDirectory(current.dir))) {
      throw new Error("Repository unavailable");
    }
    return expected.dir;
  }

  function checkCodingSession() {
    const live = getCodingSession(binding.thread);
    if (!live || live.opencode_session_id !== sessionId || live.channel_id !== binding.scope ||
        live.repo_name !== repo?.name || live.worktree_path !== repo.dir ||
        live.agent !== (opts.agent ?? "code") ||
        live.status !== (mode === "code" ? SessionStatus.ACTIVE : SessionStatus.PLANNING)) {
      throw new Error("Coding session is no longer in the requested phase");
    }
    const current = getRepo(live.repo_name);
    if (!codingRepo?.enabled || !current?.enabled || current.url !== codingRepo.url || current.dir !== codingRepo.dir) {
      throw new Error("Coding repository unavailable");
    }
  }
  if (codingTurn) checkCodingSession();
  const custom = opts.agent && opts.agent !== "code" &&
    (codingTurn || (mode === "qa" && !/^build(?:-|$)/.test(opts.agent)));
  const profile = custom && repo ? repoAgents(repo.dir).find(a => a.name === opts.agent) : undefined;
  if (custom && !profile) return;
  if (repo?.otherRepos) {
    // Never expose the primary's shared checkout alongside a coding worktree.
    // A failed clone elsewhere should not prevent work on this repository.
    const primary = repo.name;
    const others = (shared || codingTurn) && (!profile || profile.allows("external_directory"))
      ? repo.otherRepos.filter(r => r.name !== primary && eligible(r))
      : undefined;
    repo = { ...repo, otherRepos: others };
  }
  return {
    sessionId, binding, mode, repo, profile, scratchDir, shared, codingTurn, checkout, checkCodingSession,
    checkoutNames: [...checkouts.keys()],
  };
}

type Workspace = NonNullable<ReturnType<typeof resolveWorkspace>>;

/** Build the worker's tool definitions and their dispatch function from the same permission checks. */
export function workspaceTools(
  workspace: Workspace, tools: Awaited<ReturnType<typeof connectTools>> | undefined, signal: AbortSignal,
) {
  const { sessionId, binding, mode, repo, profile, scratchDir, shared, codingTurn,
    checkout, checkoutNames, checkCodingSession } = workspace;
  const allows = (name: string) => profile?.allows(name) ?? true;
  if (codingTurn) checkCodingSession();
  // MCP discovery can outlive a repository change. Check again before
  // building the instructions, summaries, guides and tool definitions.
  for (const name of checkoutNames) checkout(name);
  const files = !["description", "shorten", "enrich"].includes(mode);
  const root = files ? repo?.dir : undefined;
  // Snapshots, skill discovery and preloaded reference files bypass FileSystem's path checks.
  const restrictedReads = !allows("read") || profile?.rules.read?.some(([, allow]) => !allow);
  const image = root && !restrictedReads && allows("bash") && process.env.HARNESS_COMMAND_IMAGE;
  const definitions: ToolDefinition[] = [];
  const historyRepos = new Map<string, string>();
  const restrictedBash = profile?.rules.bash?.some(([, allow]) => !allow);
  const selectCheckout = !!repo?.otherRepos?.length && !restrictedBash;
  if (root && repo && !restrictedReads && allows("git") && allows("bash") && !restrictedBash) {
    for (const candidate of [repo, ...repo.otherRepos ?? []]) {
      if (hasGit(candidate.dir)) historyRepos.set(candidate.name, candidate.dir);
    }
    if (historyRepos.size) definitions.push(gitTool(mode === "code"));
  }
  const scratch = mode === "job" ? scratchDir : undefined;
  const canSaveOutputs = mode === "code" && allows("edit") && allows("write");
  const fileActions = ["read", "list", "grep", "glob", "write", "edit", "patch", "apply_patch"];

  function checkToolAccess(target: string) {
    if (codingTurn) {
      checkCodingSession();
      if (bindingFor(sessionId).other_history_id !== target) throw new Error("Turn superseded");
    }
    if (!profile || !root) return;
    // The primary profile governs secondary checkouts too.
    if (shared) checkout(repo?.name);
    const current = repoAgents(root).find(a => a.name === profile.name);
    // Python has the original file and command policy for this turn. Do
    // not let it act on that snapshot after any of its grants are revoked.
    if (!current || !isDeepStrictEqual(current.rules, profile.rules) ||
        [...fileActions, "git", "bash", "external_directory"].some(action => allows(action) && !current.allows(action))) {
      throw new Error("Agent profile permissions changed");
    }
    return current;
  }

  if (image) definitions.push(bashTool(selectCheckout, canSaveOutputs ? "worktree" : scratch ? "scratch" : "none"));
  const skillRepo = root && repo && !restrictedReads && allows("skill") && ["qa", "code", "planning"].includes(mode)
    ? getRepo(repo.name) : undefined;
  const catalog = skillRepo?.enabled && skillRepo.allow_skills && root ? skillCatalog(root, profile) : false;

  async function call(name: string, args: Record<string, unknown>, target: string) {
    const currentProfile = checkToolAccess(target);
    // Internal worker request. MCP tool names always have a server_ prefix.
    if (name === "authorize-worktree") {
      if (!codingTurn || !root) throw new Error("Worktree unavailable");
      return true;
    }
    if (name === "resolve-checkout") return checkout(args.repo);
    if (name === "authorize-skill") {
      if (!catalog || !skillRepo || !root || typeof args.id !== "string") throw new Error("Skill unavailable");
      if (shared) checkout(skillRepo.name);
      const current = getRepo(skillRepo.name);
      if (!current?.enabled || !current.allow_skills || current.dir !== skillRepo.dir || current.url !== skillRepo.url ||
          (catalog.include && !catalog.include.includes(args.id)) ||
          !allowsSkill(currentProfile, args.id)) throw new Error("Skill unavailable");
      return true;
    }
    if (name === "bash" && root && image) {
      const coding: CodingCommand | undefined = codingTurn ? {
        thread: binding.thread, sessionId, candidate: target,
        phase: mode === "planning" ? "planning" : "active",
      } : undefined;
      if (args.repo !== undefined && !selectCheckout) throw new Error("Checkout selection unavailable");
      const selected = args.repo === undefined ? repo?.name : args.repo;
      const readCheckout = shared || selected !== repo?.name ? () => {
        checkToolAccess(target);
        return checkout(selected);
      } : undefined;
      if (args.persist !== undefined && (!canSaveOutputs || readCheckout)) throw new Error("Command outputs require the approved worktree");
      const command = await runCommand(root, image, args.command, signal, { scratch, readCheckout, persist: args.persist, coding });
      signal.throwIfAborted();
      // A long-running formatter can outlive approval or a profile change.
      if (!readCheckout) checkToolAccess(target);
      return command;
    }
    if (name === "git") {
      const { repo: selected = repo?.name, ...query } = args;
      const directory = typeof selected === "string" && historyRepos.get(selected);
      if (!directory || typeof selected !== "string") throw new Error("Unknown checkout");
      const primary = selected === repo?.name;
      if (shared || !primary) checkout(selected);
      return queryGit(directory, query, signal, primary && mode === "code");
    }
    if (!tools) throw new Error("No tools available");
    if (currentProfile && !currentProfile.allows(name)) throw new Error("Agent permissions changed");
    return tools.call(name, args, target);
  }

  return {
    call,
    includeReferences: !restrictedReads,
    settings: {
      root, exclusions, tools: definitions, mcp: tools?.capabilities ?? [],
      codingDraft: codingTurn && hasCodingDraft(binding.thread),
      rules: profile?.rules,
      scratch,
      registeredRepo: shared ? repo?.name : undefined,
      otherRepos: repo?.otherRepos?.map(r => r.name),
      contextFiles: mode === "context" ? CONTEXT_FILE_NAMES : [],
      disabled: fileActions.filter(name => !allows(name)),
      skills: catalog,
    },
  };
}
