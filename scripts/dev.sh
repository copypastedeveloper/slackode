#!/usr/bin/env bash
# Local dev runner: sets up env paths and a local checkout of the target repo.

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"

# Load .env (export every assignment).
if [ ! -f .env ]; then
  echo "ERROR: .env not found in $ROOT" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1091
. ./.env
set +a

# Resolve repo location. Default to ./.local/repo (gitignored area).
: "${REPO_DIR:=$ROOT/.local/repo}"
: "${REPOS_BASE_DIR:=$ROOT/.local/repos}"
: "${SESSIONS_DB_PATH:=$ROOT/.local/sessions.db}"
: "${TOOLS_SEED_PATH:=$ROOT/tools.json}"
export REPO_DIR REPOS_BASE_DIR SESSIONS_DB_PATH TOOLS_SEED_PATH

mkdir -p "$(dirname "$SESSIONS_DB_PATH")" "$REPOS_BASE_DIR"

if [ -z "${REPO_URL:-}" ]; then
  echo "ERROR: REPO_URL not set in .env" >&2
  exit 1
fi

# Clone the target repo if missing.
if [ ! -d "$REPO_DIR/.git" ]; then
  echo "[dev] Cloning $REPO_URL into $REPO_DIR ..."
  GIT_TOKEN="${GIT_TOKEN:-${GITHUB_TOKEN:-}}"
  if [ -n "$GIT_TOKEN" ]; then
    GIT_ASKPASS_SCRIPT="$(mktemp)"
    printf '#!/bin/sh\necho "%s"\n' "$GIT_TOKEN" > "$GIT_ASKPASS_SCRIPT"
    chmod +x "$GIT_ASKPASS_SCRIPT"
    export GIT_ASKPASS="$GIT_ASKPASS_SCRIPT"
    export GIT_TERMINAL_PROMPT=0
  fi
  git clone "$REPO_URL" "$REPO_DIR"
fi

# Resolve AWS credentials from the user's active CLI session (SSO / login wrapper / static).
if [ "${PROVIDER:-}" = "amazon-bedrock" ]; then
  if command -v aws >/dev/null 2>&1; then
    if AWS_CREDS=$(aws configure export-credentials --format env 2>/dev/null); then
      # Output looks like: `export AWS_ACCESS_KEY_ID=...` for each var. Source it.
      eval "$AWS_CREDS"
      echo "[dev] Loaded AWS credentials from CLI session (expires ${AWS_CREDENTIAL_EXPIRATION:-unknown})."
    else
      echo "[dev] WARNING: 'aws configure export-credentials' failed — run your AWS login first." >&2
    fi
  else
    echo "[dev] WARNING: aws CLI not found; Bedrock calls will fail without AWS_ACCESS_KEY_ID/SECRET in .env." >&2
  fi
fi

if [ ! -x "${HARNESS_PYTHON:-$ROOT/.local/harness-venv/bin/python}" ]; then
  echo "ERROR: install the Harness environment with npm run setup:harness, or set HARNESS_PYTHON." >&2
  exit 1
fi
echo "[dev] Starting Slackode with Harness."
# Run tsx directly (not via npm) so SIGINT propagates to node cleanly and slackode's
# shutdown handler can run to completion before the process is killed.
exec ./node_modules/.bin/tsx src/index.ts
