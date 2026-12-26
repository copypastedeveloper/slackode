#!/bin/bash
set -e

# ── Provider configuration ──
PROVIDER="${PROVIDER:-github-copilot}"
MODEL="${MODEL:-claude-sonnet-4.6}"

# ── Pre-seed OpenCode auth ──
# Only github-copilot requires a pre-seeded auth.json (OAuth token).
# Other providers use standard API key env vars that OpenCode reads directly.
if [ "$PROVIDER" = "github-copilot" ]; then
  if [ -n "$COPILOT_TOKEN" ]; then
    AUTH_DIR="$HOME/.local/share/opencode"
    mkdir -p "$AUTH_DIR"
    # Use printf to safely embed the token without shell interpretation
    printf '{"github-copilot":{"type":"oauth","access":"%s","refresh":"%s","expires":0}}\n' \
      "$COPILOT_TOKEN" "$COPILOT_TOKEN" > "$AUTH_DIR/auth.json"
    echo "Copilot auth.json written to $AUTH_DIR/auth.json"
  else
    echo "ERROR: COPILOT_TOKEN is required when PROVIDER=github-copilot"
    echo "Run 'opencode auth login' locally, then copy the gho_ token from ~/.local/share/opencode/auth.json"
    exit 1
  fi
fi

# ── Validate provider-specific requirements ──
case "$PROVIDER" in
  github-copilot) ;;  # handled above
  anthropic)
    [ -z "$ANTHROPIC_API_KEY" ] && echo "ERROR: ANTHROPIC_API_KEY is required when PROVIDER=anthropic" && exit 1 ;;
  openai)
    [ -z "$OPENAI_API_KEY" ] && echo "ERROR: OPENAI_API_KEY is required when PROVIDER=openai" && exit 1 ;;
  amazon-bedrock)
    [ -z "$AWS_REGION" ] && echo "WARNING: AWS_REGION is not set — Bedrock may fail." ;;
  google-vertex-ai)
    [ -z "$GOOGLE_CLOUD_PROJECT" ] && echo "WARNING: GOOGLE_CLOUD_PROJECT is not set — Vertex AI may fail." ;;
  *)
    echo "Using provider: $PROVIDER — ensure its API key env var is set." ;;
esac
echo "Provider: $PROVIDER, Model: $MODEL"

# ── Clone or update the repo ──
# The checkout lives on the container's LOCAL disk, not the EFS mount at
# /app/repo. On EFS every git operation is an NFS round trip: auto-gc failed
# there (2026-03) and 1,309 pack files accumulated, the hourly pull grew to
# 10-18h and saturated the mount, and every Q&A file read/grep queued behind
# it. Local disk is ephemeral, so we clone fresh on each boot (minutes) —
# the repo is fully regenerable from GitHub and nothing here needs to persist.
# The generated context files are seeded from the old location when present.
export REPO_DIR="${REPO_DIR:-/app/repo-local}"
LEGACY_REPO_DIR=/app/repo

# Support legacy TARGET_REPO by constructing REPO_URL from it
if [ -z "$REPO_URL" ] && [ -n "$TARGET_REPO" ]; then
  REPO_URL="https://github.com/${TARGET_REPO}.git"
fi

if [ -z "$REPO_URL" ]; then
  echo "ERROR: REPO_URL is not set (e.g. REPO_URL=https://github.com/your-org/your-repo.git)"
  exit 1
fi

# Derive display name from URL if TARGET_REPO is not set
# e.g. https://gitlab.com/group/repo.git → group/repo
if [ -z "$TARGET_REPO" ]; then
  TARGET_REPO="$(echo "$REPO_URL" | sed -E 's|^https?://[^/]+/||; s|\.git$||')"
fi
export TARGET_REPO

# GIT_TOKEN with fallback to legacy GITHUB_TOKEN.
# Unset GITHUB_TOKEN afterward so OpenCode does not auto-detect the
# `github-models` provider — we route all LLM traffic through Bedrock.
GIT_TOKEN="${GIT_TOKEN:-$GITHUB_TOKEN}"
unset GITHUB_TOKEN

if [ -n "$GIT_TOKEN" ]; then
  # Use GIT_ASKPASS to supply credentials without embedding them in the URL
  # or persisting them in .git/config
  GIT_ASKPASS_SCRIPT="$(mktemp)"
  printf '#!/bin/sh\necho "%s"\n' "$GIT_TOKEN" > "$GIT_ASKPASS_SCRIPT"
  chmod +x "$GIT_ASKPASS_SCRIPT"
  export GIT_ASKPASS="$GIT_ASKPASS_SCRIPT"
  export GIT_TERMINAL_PROMPT=0
  # Authenticate gh CLI for PR creation in coding sessions
  export GH_TOKEN="$GIT_TOKEN"
else
  echo "WARNING: GIT_TOKEN is not set — clone may fail for private repos."
fi

if [ ! -d "$REPO_DIR"/.git ]; then
  if [ -e "$REPO_DIR"/.worktrees ] || [ -L "$REPO_DIR"/.worktrees ]; then
    echo "ERROR: $REPO_DIR contains worktrees without a usable main checkout. Preserve the drafts and repair Git metadata before cloning." >&2
    exit 1
  fi
  echo "Cloning ${TARGET_REPO} into ${REPO_DIR}..."
  # http.postBuffer: the initial fetch request for a repo with ~30k refs exceeds
  # git's 1MB default and is sent chunked, which fails with "RPC failed; curl 55".
  # Compose mounts the checkout itself. Git accepts an empty mount point and
  # refuses to overwrite an unrecognized directory containing files.
  if ! git -c http.postBuffer=524288000 clone "$REPO_URL" "$REPO_DIR"; then
    # A failed boot clone must not crash-loop the task. Fall back to the legacy
    # EFS checkout if it exists (slow, but the bot stays up) and say so loudly.
    if [ -d "$LEGACY_REPO_DIR/.git" ]; then
      echo "ERROR: clone into ${REPO_DIR} failed — falling back to ${LEGACY_REPO_DIR} (EFS)."
      export REPO_DIR="$LEGACY_REPO_DIR"
    else
      echo "ERROR: clone into ${REPO_DIR} failed and no fallback checkout exists."
      exit 1
    fi
  fi
  # Carry the generated context files over from the previous location so the
  # first context-gen tick is an incremental update, not a full regeneration.
  if [ "$REPO_DIR" != "$LEGACY_REPO_DIR" ] && [ -d "$LEGACY_REPO_DIR/.opencode/rules" ]; then
    mkdir -p "$REPO_DIR"/.opencode/rules
    cp "$LEGACY_REPO_DIR"/.opencode/rules/*.md "$LEGACY_REPO_DIR"/.opencode/rules/.context-sha \
      "$REPO_DIR"/.opencode/rules/ 2>/dev/null || true
  fi
else
  # The checkout lives on persistent EFS. Two things rot it over time:
  #  1) Stale *.lock files under .git/refs (and index.lock) left by git processes
  #     killed mid-op — these block every pull ("Another git process is running"),
  #     freezing the repo on an old commit. Clear ONLY those — never gc.log.lock or
  #     objects/maintenance.lock, deleting which triggers a full repack that hangs boot.
  #  2) Files deleted from the working tree by a prior image version (e.g. skills) —
  #     a plain `git pull` won't restore them.
  # So: clear the blocking locks, fetch, then hard-reset to the remote default branch
  # to force the checkout to match origin exactly (restores skills, advances commit).
  find "$REPO_DIR"/.git/refs -name '*.lock' -type f -delete 2>/dev/null || true
  rm -f "$REPO_DIR"/.git/index.lock 2>/dev/null || true

  git -C "$REPO_DIR" remote set-url origin "$REPO_URL"
  # Never let git auto-repack over NFS: that repack fails on EFS and, once it
  # has failed (gc.log), auto-gc stops forever while packs pile up. Pack
  # consolidation is done on local disk by consolidate_packs() instead.
  git -C "$REPO_DIR" config gc.auto 0
  echo "Updating ${TARGET_REPO}..."
  if git -C "$REPO_DIR" fetch origin 2>&1; then
    git -C "$REPO_DIR" reset --hard '@{u}' || echo "Reset failed, continuing with existing checkout."
  else
    echo "Fetch failed, continuing with existing checkout."
  fi
fi

# ── Neutralize repo's own agents/plugins (skills preserved) ──
node /app/dist/repo-config.js "$REPO_DIR"

# ── Copy OpenCode rules and plugin into the repo directory ──
# opencode serve uses the cwd for config, so .opencode/rules/ and
# .opencode/plugin/ need to be present where the server runs.
# opencode.json is generated by Node on boot.
mkdir -p "$REPO_DIR"/.opencode/rules
cp /app/.opencode/rules/*.md "$REPO_DIR"/.opencode/rules/

# Copy plugin package.json for dependencies
if [ -f /app/.opencode/package.json ]; then
  cp /app/.opencode/package.json "$REPO_DIR"/.opencode/package.json
fi

# ── Create directory for additional repos (multi-repo support) ──
mkdir -p /app/repos

# ── Create knowledge directory for S3-synced knowledge files ──
mkdir -p /app/knowledge

# Node reconciles commands and stale sessions after opening sessions.db. A
# surviving worktree can contain newer edits than its last saved checkpoint.
# Neither a directory name nor a listening port establishes bot ownership.

# ── Background repo updater (every hour) ──
# Refresh shared checkouts and remove repo overrides while preserving skills.
# Context regeneration is handled by the bot's configured runtime.
# Note: opencode.json is generated by Node on boot and on tool config changes,
# so we don't copy it here.
# Hard cap on one pull/fetch. The checkout lives on EFS; a pull that runs past the
# hourly cadence saturates the NFS mount and every Q&A file operation queues
# behind it (observed: 10-18h pulls, 40s+ per agent step).
REPO_SYNC_TIMEOUT="${REPO_SYNC_TIMEOUT:-1200}"

# Consolidate pack files without repacking over NFS. git's auto-gc failed on the
# EFS mount (gc.log, 2026-03) and then refused to run again, so hourly fetches
# accumulated 1,309 packs; with that many packs every git operation walks all of
# them over the network and takes hours. Copy .git to local disk (large
# sequential reads — fast), repack there, copy the single pack back, and swap
# with two renames so concurrent git commands see at most a millisecond gap.
REPO_PACK_LIMIT="${REPO_PACK_LIMIT:-50}"
consolidate_packs() {
  local repo_dir="$1" tmp count
  count=$(ls "$repo_dir/.git/objects/pack" 2>/dev/null | grep -c '\.pack$' || true)
  [ "${count:-0}" -gt "$REPO_PACK_LIMIT" ] || return 0
  echo "[repo-sync] ${count} pack files in ${repo_dir} — consolidating on local disk..."
  tmp=$(mktemp -d /app/.repack.XXXXXX) || return 0
  if cp -a "$repo_dir/.git" "$tmp/.git" \
     && rm -f "$tmp/.git/gc.log" \
     && git -C "$tmp" config gc.auto 0 \
     && git -C "$tmp" repack -a -d -q \
     && rm -rf "$repo_dir/.git-new" \
     && cp -a "$tmp/.git" "$repo_dir/.git-new"; then
    mv "$repo_dir/.git" "$repo_dir/.git-old" && mv "$repo_dir/.git-new" "$repo_dir/.git"
    rm -rf "$repo_dir/.git-old"
    echo "[repo-sync] consolidated to $(ls "$repo_dir/.git/objects/pack" | grep -c '\.pack$') pack(s)."
  else
    echo "[repo-sync] consolidation failed; repo left untouched."
    rm -rf "$repo_dir/.git-new"
  fi
  rm -rf "$tmp"
}

sync_repo() {
  local repo_dir="$1"
  local repo_name="$2"
  # Use the same worktree checks as manual sync. Suspended drafts remain
  # pinned to their own branches while the main checkout fast-forwards.
  local mode
  mode=$(node /app/dist/worktrees.js "$repo_dir") || mode=fetch
  if [ "$mode" != "pull" ] && [ "$mode" != "linked" ]; then
    echo "[repo-sync] ${repo_name} has active or unverified worktrees, fetching only."
    timeout "$REPO_SYNC_TIMEOUT" git -C "$repo_dir" fetch origin 2>&1 | sed 's/^/[repo-sync] /' || true
    return
  fi
  echo "[repo-sync] Pulling latest ${repo_name}..."
  # PIPESTATUS: the pipeline's own status is sed's, which always succeeds.
  timeout "$REPO_SYNC_TIMEOUT" git -C "$repo_dir" pull --ff-only 2>&1 | sed 's/^/[repo-sync] /'
  local pull_status=${PIPESTATUS[0]}
  if [ "$pull_status" -eq 0 ]; then
    if ! node /app/dist/repo-config.js "$repo_dir"; then
      echo "[repo-sync] Failed to prepare ${repo_name} configuration."
      return
    fi
    echo "[repo-sync] ${repo_name} updated."
    if [ "$mode" = "pull" ]; then consolidate_packs "$repo_dir"; fi
  elif [ "$pull_status" -eq 124 ]; then
    echo "[repo-sync] Pull of ${repo_name} exceeded ${REPO_SYNC_TIMEOUT}s and was killed, will retry next cycle."
  else
    echo "[repo-sync] Pull failed for ${repo_name} (exit ${pull_status}), will retry next cycle."
  fi
}

(
  while true; do
    sleep 3600
    # Sync default repo
    sync_repo "$REPO_DIR" "${TARGET_REPO}"
    # Sync any additional repos under /app/repos/
    for repo_dir in /app/repos/*/; do
      [ -d "${repo_dir}.git" ] || continue
      repo_name="$(basename "$repo_dir")"
      sync_repo "$repo_dir" "$repo_name"
    done
    echo "[repo-sync] All repos synced. Context regeneration will be triggered by the bot."
  done
) &
echo "Background repo sync started (every 60 min)."

# ── Start the Slack bot ──
# The bot now manages the OpenCode server lifecycle (start, restart on config changes).
cd /app
exec node dist/index.js
