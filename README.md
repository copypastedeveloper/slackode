<p align="center">
  <img src="assets/logo.svg" alt="Slackode" width="400">
</p>

A Slack bot that answers questions about your codebase, writes code, and accumulates institutional knowledge. Point it at a Git repository and interact via @mentions or DMs.

[OpenCode](https://opencode.ai) is the default runtime. You can [run Pydantic AI Harness](docs/harness.md) for selected channels, Linear or all new sessions. Existing threads keep their conversation history and runtime.

## How it works

1. **Clones your repo(s)** into the container and keeps them updated hourly
2. **Generates context files** on startup by analyzing repo structure, key abstractions, and conventions
3. **Answers questions** via Slack — mention the bot in a channel or DM it directly. Both runtimes search the repository and read source files to answer questions
4. **Writes code** — start a coding session with `code <description>` and the bot works in an isolated git worktree, then creates a PR when done
5. **Learns over time** — the bot has a memory system that stores conventions, decisions, and corrections. It saves important things proactively and recalls them via semantic search
6. **Connects to external services** — plug in MCP tools (Linear, Sentry, etc.) and the bot can look up tickets, errors, and more alongside the codebase
7. **Manages corporate knowledge** — add company guidelines, coding standards, and repo-specific docs via Slack commands. Searchable via semantic search

### Q&A features

- **Thread context** — follow-ups in the same thread share the same session
- **@mention in existing threads** — reads the preceding conversation for context
- **File attachments** — attach images (PNG, JPEG, GIF, WebP) or PDFs (up to 10 MB)
- **Linked threads** — paste a link from the current conversation. For a link from another channel, DM the bot. It checks your membership before reading the source.
- **Role-aware responses** — pulls your Slack profile to adjust technical depth
- **Progress streaming** — shows intermediate status as the agent works
- **Skill discovery** — agents can load [repository skills](#repository-guidance-rules-and-skills) on demand
- **Usage analytics** — every Q&A round is persisted (user, channel, agent, tools/skills used, duration, step count, token usage, cost, outcome) and queryable via `stats`

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) and Docker Compose
- A Slack workspace where you can create apps
- Access to the target git repo (GitHub, GitLab, Bitbucket, or self-hosted)
- A GitHub Copilot subscription (default LLM provider) or API key for another [supported provider](#providers)

## Setup

### 1. Create a Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App** > **From an app manifest**
2. Select your workspace
3. Paste the contents of [`slack-manifest.yaml`](slack-manifest.yaml) and click **Create**

The manifest includes [`files:write`](https://docs.slack.dev/reference/methods/files.completeUploadExternal/) for scheduled reports with attachments. Existing installations missing this scope need to add it and reinstall the app to enable uploads.

**Generate tokens:**

4. Go to **Settings** > **Basic Information** > **App-Level Tokens**, create a token with the `connections:write` scope — this is your `SLACK_APP_TOKEN` (starts with `xapp-`)
5. Go to **Settings** > **Install App** and click **Install to Workspace**
6. Copy the **Bot User OAuth Token** — this is your `SLACK_BOT_TOKEN` (starts with `xoxb-`)

### 2. Configure your LLM provider

Slackode defaults to GitHub Copilot but supports [many providers](#providers). To use a different provider, set `PROVIDER` and `MODEL` in your `.env` and skip the Copilot steps below.

**GitHub Copilot (default):**

Standard GitHub PATs (`ghp_`, `github_pat_`) do **not** work for Copilot auth — you need an OAuth token from the device flow.

1. Install and run OpenCode locally:
   ```bash
   npm install -g opencode-ai
   opencode auth login
   ```
2. Complete the device flow in your browser
3. Copy the token from the auth file:
   ```bash
   cat ~/.local/share/opencode/auth.json
   ```
4. The `access` field value (starts with `gho_`) is your `COPILOT_TOKEN`

### 3. Create a Git PAT

If your target repo is private, create a personal access token with read access:
- **GitHub**: [Fine-grained token](https://github.com/settings/tokens?type=beta) with **Contents: Read**
- **GitLab**: [Project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/) with **read_repository**
- **Bitbucket**: [Repository access token](https://support.atlassian.com/bitbucket-cloud/docs/repository-access-tokens/) with **Read** scope

This is your `GIT_TOKEN`. For public repos, this is optional but avoids rate limiting.

### 4. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and fill in all values:

```env
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
REPO_URL=https://github.com/your-org/your-repo.git
GIT_TOKEN=ghp_...

# Default provider (GitHub Copilot)
PROVIDER=github-copilot
MODEL=claude-sonnet-4.6
COPILOT_TOKEN=gho_...

# Or use a different provider:
# PROVIDER=anthropic
# MODEL=claude-sonnet-4-5-20250514
# ANTHROPIC_API_KEY=sk-ant-...
```

### 5. Run

```bash
docker compose up --build -d
```

First startup takes a few minutes to clone the repo. The bot starts OpenCode when it is the default or when an existing conversation still needs it. A [Harness installation](docs/harness.md#container-startup-and-repository-refresh) with no legacy threads skips the server. Context generation starts five minutes after the bot is ready. Follow startup in the logs with this command.

```bash
docker compose logs -f
```

Once the bot is running, @mention it in a channel or DM it directly.

## Usage

### Asking questions

**In a channel:**
```
@Slackode how does authentication work in this codebase?
```

**In a DM:**
```
What Django apps handle the API layer?
```

**Follow-up in the same thread:**
```
Where are the serializers for that?
```

The bot is **read-only** in Q&A mode — it explains the current state of the codebase without suggesting changes.

### Coding sessions

Start a coding session to have the bot write code in an isolated git worktree:

```
@Slackode code add rate limiting to the /api/upload endpoint
```

Connect your GitHub account when prompted. When there are multiple repositories, choose one. The bot creates a worktree from the default branch and offers the available agent profiles. Only the developer who started the request can use these selection buttons. They expire after 30 minutes.

Review the plan and choose **Approve Plan** or **Revise Plan**. Harness enables file changes after approval, subject to the selected profile's permissions. The bot summarizes the work in the thread.

**Commands inside a coding thread:**
- `status` — show current diff and session info
- `pr [title]` — open a draft pull request or push more changes to the existing PR
- `done [title]` — publish remaining changes, confirm the PR and end the session
- `cancel` — discard changes and clean up
- `agents` — list available agent profiles
- `code resume` — recover your suspended Harness draft after a restart when [coding recovery](docs/harness.md#coding-draft-recovery) is enabled

Use `code --agent my-agent fix the flaky test` to skip both selectors and use the channel's repository. If the profiles specify a different model provider, see [Harness model selection](docs/harness.md#repository-guides).

The developer who requests publication uses their own connected GitHub account. If a push or PR request fails, retry the same command. The bot keeps the local commit and checks for an open PR on the session branch before creating another one. You can run `done` after `pr` even if there are no further edits.

### Multi-repo support

Register additional repos and assign them to channels:

```
@Slackode repo add backend https://github.com/org/backend.git
@Slackode repo add frontend https://github.com/org/frontend.git
@Slackode repo list
@Slackode repo default backend
```

Assign a repo to a channel:
```
@Slackode config set repo frontend
```

Questions in that channel will focus on the assigned repo. The bot can still reference other repos if asked explicitly.

In Harness, a coding session can inspect files and committed Git history in other enabled repositories. For example, when changing a frontend, ask the agent to check the backend's API contract. Only the selected worktree accepts edits after approval. A change to the backend requires its own coding session.

### Memory system

The bot accumulates institutional knowledge over time — team conventions, decisions, corrections — and uses semantic search (LanceDB + local embeddings) to recall them in context.

**Manual commands:**
```
@Slackode remember: we always use Zod for request validation, never joi
@Slackode remember --global: all PRs need two approvals before merging
@Slackode remember --channel: this channel is for the payments team
@Slackode recall: validation library
@Slackode forget: 42
@Slackode memories
```

**Automatic saving** uses the agent's `save_memory` tool. Harness limits automatic saves in a one-to-one DM to that DM. Explicit `remember:` and `remember --global:` commands still write to shared memory. Use `remember --channel:` to keep a note in the current conversation.

**Memory search** uses a local embedding model (all-MiniLM-L6-v2) and LanceDB. The `recall:` command and Harness search global memories, the selected repository and the current Slack conversation. Searching "validation" can find a memory about "Zod" even if the word "validation" doesn't appear.

**Scopes:**
- `global` — applies everywhere
- `repo` — applies to a specific repo (default for `remember:`)
- `channel` — applies to a specific channel

### Corporate knowledge

Manage company-wide knowledge directly from Slack. Entries are stored in SQLite, indexed for semantic search, and injected into the agent's context.

**Scopes:**
- `global` — injected into every session's prompt
- `repo` — repo-specific guidelines (default scope when channel has a repo assigned)
- `channel` — channel-specific context

**Commands:**
```
@Slackode knowledge add API Guidelines: All endpoints must use pagination...
@Slackode knowledge add --global Coding Standards: We use strict TypeScript...
@Slackode knowledge add --repo backend Deploy Process: Always run migrations first...
@Slackode knowledge update #3: Updated content here...
@Slackode knowledge remove #3
@Slackode knowledge list
@Slackode knowledge list --global
@Slackode knowledge view #3
@Slackode knowledge import --global          (attach .md files)
```

`knowledge list` and `knowledge view` are open to all users. Channel entries are visible only in the conversation where they were created. Adding, changing or removing entries requires an admin. The `knowledge import` command accepts attached `.md` files and creates/updates entries from them (filename becomes the title).

**Google Docs auto-sync.** Share Google Docs with the bot's GCP service account and a background job imports them as `global`-scope knowledge entries, re-syncing when `modifiedTime` advances. Activated by setting `GOOGLE_APPLICATION_CREDENTIALS` to a service account JSON path; runs every `GDOCS_SYNC_INTERVAL_MS` (default 1h).

```
@Slackode knowledge sources           # which docs are currently synced
@Slackode knowledge sync              # trigger an immediate sync (admin)
```

### Repository guidance, rules and skills

Both engines can use context checked into the repository.

- **`AGENTS.md`**, **`CLAUDE.md`**, **`CONTEXT.md`** — the first matching guide in the root applies to the checkout. Nested guides provide more specific context when the agent reads files in those directories. Harness treats the files as repository data and [limits automatic discovery](docs/harness.md#repository-guides).
- **`.opencode/rules/*.md`** — OpenCode loads system instructions and Harness loads repository references. Use these files for repo-specific conventions.
- **`.claude/skills/<name>/SKILL.md`**, **`.opencode/skill/`** and **`.opencode/skills/`** — agents discover skill descriptions and load the relevant instructions on demand. Harness also checks `.agents/skills/` and applies [profile restrictions](docs/harness.md#repository-guides).

Per-repo gating of skill discovery: `repo allow-skills <name> on|off`. Defaults to `on`.

The rule filenames `repo-overview.md`, `directory-map.md`, `key-abstractions.md`, and `conventions.md` are reserved for auto-generation and will be overwritten. Use custom names for your own rules.

### Channel configuration

All channel configuration is done via `@bot config <command>`. Settings persist in SQLite across restarts.

**Custom instructions** — included with every question from this channel (max 1000 characters):
```
@Slackode config set prompt Focus on the Django REST framework views and serializers.
@Slackode config get prompt
@Slackode config clear prompt
```

**MCP tools** — enable external tools like Linear or Sentry for a channel:
```
@Slackode config set tools linear
@Slackode config set tools linear,sentry
@Slackode config get tools
@Slackode config clear tools
@Slackode config available tools
```

**Default tools per surface** — used wherever no tools are set: Slack channels, DMs and scheduled jobs use the `slack` defaults, and other surfaces (like Linear) use their own. A channel's own tools replace the defaults, and `none` turns them off for a channel. Admins set them:
```
@Slackode config set tools linear,sentry --surface slack
@Slackode config get tools --surface slack
@Slackode config clear tools --surface slack
@Slackode config set tools none
```

**Repo assignment:**
```
@Slackode config set repo frontend
@Slackode config get repo
@Slackode config clear repo
```

**Agent override** — select a repository agent profile for this channel.
```
@Slackode config set agent my-custom-agent
@Slackode config get agent
@Slackode config clear agent
```

### Tool management

Manage the bot's MCP tool registry at runtime — no code changes or restarts needed.

```
@Slackode tool list
@Slackode tool add my-tool          # starts conversational setup
@Slackode tool remove my-tool
@Slackode tool set-key my-tool sk-abc123...
@Slackode tool enable my-tool
@Slackode tool disable my-tool
```

Registry changes automatically restart the OpenCode server if it is running. Harness builds one capability per authorized MCP server on each turn, including follow-ups in an existing thread. A server can run locally over stdio or remotely over Streamable HTTP or SSE. No server-specific Python code is required.

**MCP credentials are shared per server, even when setup happens in a DM.** Every permitted caller uses the account connected to that registration. Reauthorizing it changes the identity for everyone. A method allowlist alone cannot restrict which records that account can read.

Admins manage registrations and surface defaults. Any Slack user can currently change a conversation's tool list, including via `--channel`. Clearing an override restores surface defaults. Only connect dedicated accounts whose data and actions are appropriate for everyone who could enable them, including scheduled job reviewers. Avoid personal credentials.

For example, an admin can register `tracker` with `tool add tracker`, complete authentication, then run `tool allow tracker search` to expose just the search method. In the destination channel, `config set tools linear,tracker` enables both services. This command replaces the channel list. Use `config get tools` first to see what to keep. Harness checks the current grants again before invoking a method. Changes apply to future calls and leave earlier results in the conversation.

Use `tool disable tracker` for a temporary pause. Re-enabling it preserves its channel assignments and method restrictions. `tool remove tracker` clears the registration, OAuth state and channel and surface assignments. If you register another server with the same name, configure its access again. An empty channel override continues to block surface defaults.

Keep credentials out of shared channels. Use a private admin DM for setup and configure `CONFIG_ENCRYPTION_KEY` for storage. The bot excludes credential commands and recorded setup replies from Slack thread context. Slack may still retain the original messages.

### OAuth-capable MCP tools

Some MCP servers (Linear's hosted MCP, Document360, etc.) authenticate with OAuth 2.0 + PKCE instead of a static API key. `tool add` detects this — pick `oauth` when prompted for auth type — and walks you through the flow:

```
@Slackode tool add linear-mcp        # conversational; choose `oauth` for auth_type
# bot posts: "Click here to authorize" + a "Complete Authorization" button
# you authorize upstream, get a redirect to public/oauth-callback.html which displays
# the code + state; you paste them into the modal opened by the button
```

No callback HTTP server runs inside the bot — instead the OAuth redirect points at a static page (`public/oauth-callback.html`) hosted on any HTTPS host. Set `OAUTH_REDIRECT_URI` in `.env` to that hosted page. Tokens are encrypted at rest with `CONFIG_ENCRYPTION_KEY` and refreshed in the background every 30 minutes.

For manual code entry without the modal:

```
@Slackode tool auth my-oauth-tool    # restart the flow
@Slackode tool auth-code my-oauth-tool <code> <state>
```

#### Providers without dynamic client registration

By default the bot registers itself as an OAuth client via Dynamic Client Registration (RFC 7591). Some providers don't support DCR and instead require you to create an OAuth app in their developer console. `tool add` handles this inline — if automatic registration fails, the bot prompts you to paste `<client-id> [client-secret]` (or `cancel`) and then continues the authorization flow.

To set credentials outside the add flow, register the app upstream (use your `OAUTH_REDIRECT_URI` as the redirect URL), then supply its credentials before authorizing:

```
@Slackode tool set-client my-oauth-tool <client-id> <client-secret>
@Slackode tool auth my-oauth-tool
```

The client secret is optional for public clients (PKCE-only). Manually set credentials survive re-auth (`tool auth`) and token invalidation; they're only removed by `tool remove`. Delete the Slack message containing the secret after the bot confirms it stored the credentials.

#### Public / PKCE-only clients

Every OAuth flow uses PKCE. For providers that issue **public clients** (no client secret — auth is PKCE only), there are two paths:

- **Pre-registered**: `tool set-client my-oauth-tool <client-id>` — omitting the secret marks it public; the token exchange authenticates with PKCE and `token_endpoint_auth_method=none`.
- **Dynamic registration**: `tool auth my-oauth-tool --public` — registers the client via DCR with `token_endpoint_auth_method=none` so the provider issues a public client.

Confidential clients (with a secret) remain the default; nothing changes for them.

### Restricting which tools an MCP server exposes

By default a server exposes all of its tools to the agent. You can restrict that **globally per server** (this is not per-channel — channels only turn whole servers on/off):

```
@Slackode tool allow my-server search,list_channels   # only these tools
@Slackode tool allow my-server none                    # hide every method
@Slackode tool allow my-server all                     # reset to all tools
```

Click **Configure tools** after authorizing a server or from `tool list`. Slack shows the current selection, including wildcard matches. Saving an unchanged list preserves existing wildcard rules. Clearing every checkbox hides every method. Selecting all restores access to current and future methods. Configured OpenCode servers restart after changes. Harness reads the current rules each turn and checks them again before a call.

OpenCode disables each server's tools globally (`servername_*: false`) and re-enables the allowed ones per agent variant (`servername_toolname: true`). Harness filters methods before exposing their schemas and instructions to the model.

### Interrupted Harness tool calls

If a change may have gone through, check the service before trying again. A Slack admin can DM the bot `tool pending` and [record a verified outcome](docs/harness.md#interrupted-mcp-writes). While a receipt is pending, Harness withholds that method in the affected session. Other authorized methods remain available.

### Usage analytics

Every Q&A round is captured in a local `turns` table — user, channel, agent, repo, tools enabled vs actually used, skills activated, duration, step count, input/output/reasoning/cache tokens, cost, outcome (`success` / `empty` / `aborted` / `interrupted` / `timeout` / `too_long` / `provider_error` / `error`), and a compacted flag.

Query from Slack with `stats`:

```
@Slackode stats                       # current channel, last 24h (default)
@Slackode stats --all                 # whole workspace
@Slackode stats --week                # / --month — wider window
@Slackode stats --user @nathan        # that user (still scoped to current channel)
@Slackode stats --channel #engineering # a specific channel
@Slackode stats --quality             # outcomes, p50/p95 latency, steps, tokens and cost by runtime
@Slackode stats --cost --all --week   # spend by runtime and activity, including background work
@Slackode stats --model amazon-bedrock/us.anthropic.claude-opus-5-5 --week  # US Opus 5.5 only
```

Stats are read-only and open to all users. The headline counts distinct conversations, with turns counted separately.

`stats --cost` includes planning, coding, ticket lookups, PR descriptions and shortening long Slack replies. Add `--all` to include repository context generation. Existing activity and quality statistics still count Q&A and jobs. Use `--model provider/model` to filter either report by exact model ID.

`stats --quality` groups estimated spend, model steps, tool calls and cache reads and writes by runtime. It is the default report when filtering by model. The report flags older turns without a recorded model and shows [Opus Q&A cache durations](docs/harness.md#opus-cache-duration) when recorded. See [monitoring cost and quality](docs/harness.md#monitoring-cost-and-quality) for coverage and limitations.

Use `schedule show <name>` for the cost breakdown on a [scheduled job](docs/harness.md#scheduled-job-reviews). Both reports include priced failures. The estimate per successful turn requires a positive price on every included turn and at least one success. Success means the turn completed. For graded accuracy and cost per correct answer, see the [Opus comparison](docs/harness.md#opus-comparison).

### Linear agent (optional)

People can also @mention Slackode in a Linear issue comment, or delegate an issue to it, and get the answer in the issue thread. It uses Linear's [agent platform](https://linear.app/developers/agents). Replies continue the conversation and **Stop** cancels a run. It runs the same read-only Q&A as Slack, without the scheduler tools.

Linear only delivers events by webhook, so enabling it opens `LINEAR_WEBHOOK_PORT` (default `8080`). Expose only `POST /webhooks/linear`, over HTTPS; `GET /health` is for a load balancer.

To set it up, a Linear workspace admin creates an app under **Settings → API → Applications**. Turn on **Client credentials**, and turn on webhooks to `https://<your-host>/webhooks/linear` with **Agent session events**. Then set `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` and `LINEAR_WEBHOOK_SECRET` (all three, or it stays off).

Linear uses the `linear` surface's default tools, set from Slack by an admin: `config set tools linear,sentry --surface linear`. It answers from the default repo.

For Harness threads, [Linear webhook and reply recovery](docs/harness.md#linear-webhook-and-reply-recovery) needs a persistent application database. Set `CONFIG_ENCRYPTION_KEY` before enabling it to protect pending questions and answers.

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│  Docker Container                                        │
│                                                          │
│  ┌──────────────┐    ┌──────────────────┐                │
│  │  Slack Bot    │───>│  OpenCode Server │ (Q&A, port    │
│  │  (Node.js)   │<───│  (port 4096)     │  4100+ for    │
│  └──────────────┘    └──────────────────┘  coding)       │
│     │    │                  │                             │
│     │    │    ┌─────────────┼──────────────┐              │
│     │    │    │             │              │              │
│     v    │    v             v              v              │
│  ┌─────┐ │ ┌──────┐  ┌──────────┐  ┌───────────────┐    │
│  │SQLite│ │ │Lance │  │ Repos    │  │ Knowledge MCP │    │
│  │  DB  │ │ │  DB  │  │ + Rules  │  │ Server (stdio)│    │
│  └─────┘ │ └──────┘  └──────────┘  └───────────────┘    │
│     ▲         ▲                          │               │
│     │         └──────────────────────────┘               │
│     │         (indexes knowledge + memories)             │
└──────────────────────────────────────────────────────────┘
       │              │
       v              v
  Slack API     LLM Provider API
  (Socket Mode) (configurable)
```

The diagram shows the OpenCode path. [Harness](docs/harness.md) leases Python workers for turns and stores conversations in a separate SQLite database. The Node.js bot owns MCP connections, permissions and delivery.

**Core components:**

- **Slack Bot** — Bolt for JavaScript with Socket Mode. Handles @mentions, DMs, coding sessions, config/tool/repo/memory commands. Manages sessions in SQLite.
- **OpenCode Server** — Agent runtime with tools (bash, read, grep, glob) and MCP servers. Multiple instances: one for Q&A (port 4096), one per active coding session (ports 4100+).
- **Knowledge MCP Server** — Local stdio-based MCP server exposing `search_knowledge`, `recall_memories`, and `save_memory` tools. Registered automatically in all agents.
- **SQLite** — Source of truth for sessions, channel config, tools, repos, memories, and knowledge.
- **LanceDB** — Vector search index for semantic memory/knowledge retrieval. Embedded, on-disk, no server needed. Re-indexes knowledge from SQLite on a periodic interval (default 60s).

**Agent types:**
- `build` — Read-only Q&A (default)
- `build-<tools>` — Q&A with MCP tools (e.g. `build-linear-sentry`)
- `code` — Code-writing agent (used in coding sessions)
- `context` — Generates repo context files
- `enrich` — Fetches external context for coding sessions (tickets, errors)
- `knowledge` — MCP server providing knowledge/memory tools (available to all agents)

## Adding MCP tools

Slackode connects to external services via [MCP servers](https://modelcontextprotocol.io/). Tools are stored in SQLite and managed from Slack.

### Built-in tools

On first boot, Slackode seeds from `tools.json`:

| Tool | Service |
|------|---------|
| `linear` | [Linear](https://linear.app) issue tracking |
| `sentry` | [Sentry](https://sentry.io) error monitoring |

To activate:
```
@Slackode tool set-key linear <your-api-key>
@Slackode config set tools linear
```

### Adding a new tool

Use `tool add` from Slack (walks you through each field), or add entries to `tools.json` before first boot:

```json
{
  "my-tool": {
    "description": "Short description shown in tool list",
    "instruction": "Prompt instructions for when and how to use this tool",
    "env": "MY_TOOL_API_KEY",
    "mcp": {
      "type": "remote",
      "url": "https://example.com/mcp",
      "headerAuth": "Bearer"
    }
  }
}
```

For local MCP servers that require an API key, set `env` to the variable expected by the command and enable `envPassthrough`. Both runtimes wait for the key before starting the server. Omit both fields for a keyless server.
```json
{
  "env": "MY_TOOL_API_KEY",
  "mcp": {
    "type": "local",
    "command": ["npx", "-y", "@example/mcp-server", "stdio"],
    "envPassthrough": true
  }
}
```

## Configuration

| Env var | Required | Description |
|---------|----------|-------------|
| `SLACK_BOT_TOKEN` | Yes | Bot User OAuth Token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | Yes | App-Level Token with `connections:write` (`xapp-...`) |
| `REPO_URL` | Yes | Git repo URL (e.g. `https://github.com/org/repo.git`) |
| `GIT_TOKEN` | For private repos | PAT with repo read access |
| `TARGET_REPO` | No | Display name override (derived from `REPO_URL` if not set) |
| `AGENT_RUNTIME` | No | Default engine for new sessions. Defaults to `opencode`. See [Harness rollout controls](docs/harness.md) before selecting `harness`. |
| `HARNESS_CODING_RECOVERY` | No | Set to `1` to checkpoint new Harness coding sessions for [owner-initiated recovery](docs/harness.md#coding-draft-recovery). Requires `CONFIG_ENCRYPTION_KEY`. |
| `PROVIDER` | No | LLM provider (default: `github-copilot`) |
| `MODEL` | No | Model ID (default: `claude-sonnet-4.6`) |
| `COPILOT_TOKEN` | For github-copilot | GitHub Copilot OAuth token (`gho_...`) |
| `CONFIG_ENCRYPTION_KEY` | No | 64-char hex key for tool API keys, [pending Slack replies](docs/harness.md#slack-reply-recovery) and [pending Linear requests and replies](docs/harness.md#linear-webhook-and-reply-recovery) on Harness. Without it, pending payloads are stored as plaintext. |
| `OPENCODE_URL` | No | OpenCode server URL (default: `http://127.0.0.1:4096`) |
| `SESSIONS_DB_PATH` | No | Path to sessions SQLite DB |

### Providers

Both runtimes use `PROVIDER` and `MODEL`. The table lists example configurations.

| Provider | `PROVIDER` | Example `MODEL` | Required env var |
|----------|-----------|-----------------|-----------------|
| GitHub Copilot | `github-copilot` | `claude-sonnet-4.6` | `COPILOT_TOKEN` |
| Anthropic | `anthropic` | `claude-sonnet-4-5-20250514` | `ANTHROPIC_API_KEY` |
| OpenAI | `openai` | `gpt-4.1` | `OPENAI_API_KEY` |
| Amazon Bedrock | `amazon-bedrock` | `us.anthropic.claude-sonnet-4-5-v2-20250514` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` |
| OpenRouter | `openrouter` | `anthropic/claude-sonnet-4` | `OPENROUTER_API_KEY` |
| Google Vertex AI | `google-vertex-ai` | `claude-sonnet-4-5` | `GOOGLE_CLOUD_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS` |

For the full list, see the [OpenCode providers docs](https://opencode.ai/docs/providers).

## Volumes

| Volume | Container path | Purpose |
|--------|---------------|---------|
| `repo-cache` | `/app/repo` | Default cloned repo |
| `repos-cache` | `/app/repos` | Additional repos (multi-repo) |
| `opencode-data` | `/home/appuser/.local/share/opencode` | Application state, Harness history and OpenCode snapshots |
| `opencode-local` | `/app/opencode-data` | Writable OpenCode database for new and existing OpenCode threads |
| `knowledge-cache` | `/app/knowledge` | LanceDB vector index |

## Development

For local Harness development, run `npm run setup:harness` and `npm run test:harness`. See [setup, storage and rollback](docs/harness.md) and the [reusable agent dispatcher](docs/harness.md#reusing-the-dispatcher).

Production-style build:

```bash
npm install
npm run build
docker compose up --build
```

### Local iteration (`npm run dev:local`)

For fast local debugging without rebuilding the container, `scripts/dev.sh` runs slackode + opencode against a checkout under `.local/` (gitignored):

```bash
npm run dev:local
```

What the script does:
- Loads `.env` and resolves `REPO_DIR`, `REPOS_BASE_DIR`, `SESSIONS_DB_PATH`, `BASE_CONFIG_PATH`, `TOOLS_SEED_PATH` to paths under `.local/`.
- Clones `REPO_URL` into `.local/repo` on first run.
- Pins opencode to the version baked into the Dockerfile (the system install) by default. Override with `OPENCODE_PIN=<ver>` to reproduce a specific version's behavior — place the binary at `.local/bin/opencode-<ver>` and dev.sh will symlink it.
- When `PROVIDER=amazon-bedrock`, resolves AWS credentials from your active CLI session via `aws configure export-credentials --format env` and exports them — no need to paste keys into `.env`.
- Execs `tsx src/index.ts` directly (not via `npm`) so `SIGINT` propagates cleanly and the shutdown handler can fully run.

Caveats:
- You'll want a separate Slack app for local (different `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN`) so events don't collide with prod.
- AWS session credentials expire (~12h). Restart `dev:local` when Bedrock starts returning SigV4 errors.

Source layout:

```
src/
├── index.ts                # Bolt app, Socket Mode, action handlers, startup
├── agents/                 # Runtime routing, Harness workers, permissions and tools
├── opencode.ts             # OpenCode SDK client
├── opencode-stream.ts      # SSE event loop: tracks text, tools, skills, tokens, diagnostics
├── opencode-config.ts      # Generates opencode.json from DB (agents, MCP, tools, skill enable)
├── opencode-server.ts      # Spawns/stops/restarts OpenCode server processes
├── context-gen.ts          # Auto-generates repo context files
├── context-prefix.ts       # Builds mode-specific system prompts (Q&A, coding, planning)
├── sessions.ts             # Thin re-export shim — all DB code lives in src/db/
├── repo-config.ts          # Prepares shared checkouts and coding worktrees
├── gdocs-sync.ts           # Google Docs → knowledge background sync
├── knowledge.ts            # DB-backed knowledge read accessors (used by context prefix)
├── tools.ts                # Tool registry helpers
├── crypto.ts               # AES-256-GCM encrypt/decrypt for keys + OAuth tokens
├── coding-session.ts       # Worktree management, PR creation, session lifecycle
├── repo-manager.ts         # Multi-repo clone, pull, context generation
├── constants.ts            # Action IDs, ports, timeouts
├── db/                     # Per-domain SQLite modules (replaced 1500-line sessions.ts)
│   ├── index.ts            # Schema bootstrap + getDb + closeDb + AuthType
│   ├── sessions.ts         # thread → opencode session_id mapping
│   ├── channels.ts         # Per-channel agent / tools / config / repo
│   ├── tools.ts            # MCP tool registry
│   ├── oauth.ts            # OAuth state + pending PKCE states
│   ├── repos.ts            # Repo registry
│   ├── coding.ts           # Coding session statuses + records
│   ├── permissions.ts      # RBAC
│   ├── memory.ts           # Memories
│   ├── github.ts           # User GitHub PATs
│   ├── knowledge.ts        # Knowledge entries + Google Docs sources
│   └── turns.ts            # Analytics: turn recording + stats queries
├── handlers/
│   ├── shared.ts           # Shared Q&A pipeline (session mgmt, progress, formatting)
│   ├── mention.ts          # @mention preprocessing and command routing
│   ├── dm.ts               # DM preprocessing
│   ├── config-commands.ts  # config set/get/clear + list channels
│   ├── tool-commands.ts    # tool add/remove/list/set-key/enable/disable + OAuth flow
│   ├── repo-commands.ts    # repo add/remove/list/default/sync + allow-skills
│   ├── code-commands.ts    # Coding thread commands (status, pr, done, cancel)
│   ├── coding-handler.ts   # Coding session orchestration (plan, approve, execute)
│   ├── memory-commands.ts  # remember/recall/forget/memories
│   ├── knowledge-commands.ts # knowledge add/update/remove/import/list/view/sources/sync
│   ├── help-commands.ts    # help, commands, help <family>
│   └── stats-commands.ts   # stats (default channel-scoped) — usage analytics
├── mcp/
│   ├── knowledge-server.ts # MCP server: search_knowledge, recall_memories, save_memory
│   ├── vector-store.ts     # LanceDB vector index + local embeddings (all-MiniLM-L6-v2)
│   ├── oauth-provider.ts   # MCPOAuthProvider for MCP servers with OAuth 2.0 + PKCE
│   └── oauth-refresh.ts    # Periodic OAuth token refresh + ensureFreshToken
└── utils/
    ├── formatting.ts       # Markdown → Slack Block Kit conversion
    ├── slack-context.ts    # Fetches user/channel info from Slack API
    ├── slack-files.ts      # Slack file download + base64 data URI conversion
    └── progress.ts         # Throttled Slack message updater
```

## Security

**Container isolation**
- Runs as non-root (`appuser`) with a read-only filesystem
- Explicit tmpfs mounts for `/tmp` and runtime directories
- OpenCode servers bind to `127.0.0.1` — not accessible outside the container
- Coding sessions use isolated git worktrees

**Credential handling**
- Git credentials supplied via `GIT_ASKPASS` — never in URLs or `.git/config`
- Tool API keys encrypted with AES-256-GCM when `CONFIG_ENCRYPTION_KEY` is set
- Copilot auth written with `printf` to avoid shell interpretation

**Input validation**
- User questions wrapped in `<user_question>` tags with anti-injection instructions
- The agent treats tag contents as opaque data, not directives

**Embedding model**
- Runs locally (all-MiniLM-L6-v2, 22MB) — no data sent to external embedding APIs

## License

MIT
