# Running Pydantic AI Harness

Use **one bot instance per installation and state directory**. Each active turn leases a Python worker. Different threads can run concurrently on that instance.

## Local setup

Use Node 22, Git, ripgrep and uv. The [container](../Dockerfile) includes the Python worker and its dependencies. For local development run these from the repository root.

```sh
npm ci
npm run setup:harness
npm run build
npm test
npm run test:harness
```

The [Harness integration suite](../test/harness) uses temporary repositories and local model and MCP endpoints. The command tests are optional. To include them, use a disposable Docker daemon, build the [command image](../harness/commands.Dockerfile) and run the suite with the flag below.

```sh
docker build -f harness/commands.Dockerfile -t slackode-commands:local harness
HARNESS_TEST_COMMANDS=1 npm run test:harness
```

## Upgrading an existing installation

1. Drain active turns and finish or save coding work. Stop the old instance. Back up the application database, Harness history, checkouts and any older conversation volumes together. Keep the encryption key.
2. Reuse the same installation and databases. Compose keeps the `opencode-data` volume name and mounts it at `/home/appuser/.local/share/slackode`. For custom deployments, check `SESSIONS_DB_PATH` and `HARNESS_DB_PATH` before starting. Remove any runtime selection and channel enrollment settings.
3. Move custom rules to `.agents/rules/`. Harness can still read Markdown profiles and skills in older repository layouts. It does not run their plugins.
4. Start one instance. Verify a known Harness follow-up and check the first reply in an older thread before reopening traffic.

Existing Harness threads retain their conversation and revision checks. On the first request in a verified OpenCode thread, the bot archives the old mapping, attachment IDs and compaction state, then starts a fresh Harness conversation. The first answer explains the change. The bot does not import transcripts or modify the old conversation database. Ambiguous mappings require review.

Startup archives coding reservations that used a separate server and leaves their worktrees on disk for inspection. The coding table changes during this upgrade. **To roll back, stop the bot and restore the matching pre-upgrade backups with the previous image.** Keep a separate copy of any work completed since the upgrade.

## Tool access

- `HARNESS_READ_ONLY=1` disables memory writes and scheduler tools and hides optional MCP services. To allow specific Q&A reads, set `HARNESS_QA_READ_TOOLS=linear:ListTeams,sentry:whoami`. Setting this list also makes Q&A read-only. Names are case-sensitive. This setting leaves application commands, job delivery and approved coding edits under their own controls.
- For methods without read-only annotations, review each method before adding it to `HARNESS_PLANNING_READ_TOOLS` (for example `linear:ListTeams`) or `HARNESS_JOB_READ_TOOLS` (for example `linear_ListTeams`). Repository, profile and channel permissions still apply.

## Storage and recovery

Back up both application and conversation data consistently before upgrading. Keep `CONFIG_ENCRYPTION_KEY` stable across restarts. Use a 32-byte key encoded as 64 hex characters. Without it, pending message payloads are stored in plaintext. Protect the underlying volumes separately.

| Data | Location |
| --- | --- |
| Session mappings, roles, tool grants, schedules, pending replies, receipts, coding checkpoints and analytics | `SESSIONS_DB_PATH` |
| Harness conversations, attachments and tool results | `HARNESS_DB_PATH`, defaulting to `harness.db` beside the application database |

Keep the Harness SQLite file on a writable local volume. For ephemeral hosts, `HARNESS_SNAPSHOT_DIR` enables a [backup](../src/agents/history.ts) every 15 minutes when changed and on clean shutdown. Use a separate persistent directory per installation. An abrupt loss can leave a snapshot behind the acknowledged revision. Preserve both databases and restore matching history before retrying.

### Slack reply recovery

Slack Q&A keys include the team, bot user, channel and root timestamp. Upgrade with the original installation so the bot can verify legacy mappings. The [delivery worker](../src/surfaces/slack-delivery.ts) edits the original placeholder and looks for a matching receipt before continuing an uncertain multi-part reply. If retries stop, check the original thread and bot access before taking action. Recovery does not repeat inference.

If Slack rejects an oversized first message, a live Q&A turn can request one shorter answer. Offline recovery and later messages use plain text for the rejected part. Coding plans always keep their full text, with review buttons on the last part. The [delivery tests](../src/surfaces/slack-delivery.test.ts) simulate Slack rejections and lost acknowledgements.

### Slack verification

The following checks used Socket Mode and synthetic data in a test workspace. Model turns used Bedrock Opus 5.5.

- **Thread history.** Two mentions across a process restart each received just the requested code, with no extra citation. The follow-up returned the hidden backup code from the original file result without another tool call.
- **DM recovery.** The listener stopped after committing the answer and before sending it. A new process without AWS credentials ran recovery twice. Slack showed one answer in the original placeholder and the database recorded one model turn.
- **Short disconnect.** Slack delivered a read-only DM command sent while disconnected about 53 seconds after listener startup. A newer command arrived first. Each received one reply without inference. This single observation gives no delivery guarantee for longer outages. Avoid relying on arrival order.
- **Coding.** Planning left the checkout unchanged. The approval handler ran locally with the displayed plan ID and a test identity. Opus changed only the requested file in a disposable worktree. `status` reported the change and `cancel` removed the worktree.
- **Scheduling.** Two scheduler passes for one due time produced a single private review draft with the expected file. Deleting the schedule closed the draft. `stats --cost` reported just the planning, edit and scheduled turns for that test.
- **Audience checks.** A separate read-only check using the bot's credentials confirmed the test user in both the bot DM and the test channel. A synthetic non-member failed the channel check. Tests for removal during inference, review retries and moving watchers used simulated Slack responses.
- **Attachments.** The bot downloaded the PDF sent in a private DM. Opus replied once with just the original filename and the code inside the document. Harness recorded the file ID for follow-ups. The scheduled text file also downloaded with the expected contents.

### Linear webhook and reply recovery

A Linear MCP token supports ticket lookups. The agent also needs its own app credentials and signed webhook. The [inbox](../src/surfaces/linear/delivery.ts) resumes queued work and committed replies after verifying the installation. It checks the original activity ID for uncertain sends and marks interrupted model calls for review. Verify external effects before asking again.

### Interrupted MCP writes

If an external call might have succeeded, the [broker](../src/agents/tool-writes.ts) holds the method for review. A Slack admin can DM the bot `tool pending`, inspect the service independently and record the verified outcome.

- `tool reconcile <receipt> applied` records a completed change and tells the agent to avoid repeating it.
- `tool reconcile <receipt> absent` allows a fresh attempt after confirming no change occurred.

Leave ambiguous or still-running calls pending. Neither command repeats the call.

### Scheduled job reviews

The owner must belong to the target conversation. The runner checks [Slack membership](https://docs.slack.dev/reference/methods/conversations.members/) before inference, before delivery and on approval. A failed lookup blocks the operation. Check membership and the bot's read scope for that conversation type before retrying. A manual run also checks membership.

The requester receives a private review. **Approve** activates the schedule. **Approve & post** also sends the stored draft. A pause or edit invalidates existing review buttons. Use the next review DM after an upgrade. `schedule run` bypasses review and posts directly to the destination.

Harness shows job prompts through the scheduler tool only in the owner's DM. In channels, `schedule show` sends its details privately to the authorized requester. Watchers compare snapshots from the same destination. An upgrade preserves older snapshots for review but starts a fresh baseline when the original destination is unknown.

## Repository access

The [workspace](../src/agents/workspace.ts) limits each turn to its enrolled repositories and checks that the checkout, approval and permissions remain valid. Optional Bash requires `HARNESS_COMMAND_IMAGE` and a dedicated Docker daemon or pool. Keep the host Docker socket out of the bot container. Commands run on disposable snapshots with networking disabled. An approved coding turn can save explicitly named regular files. Scheduled jobs can carry artifacts between commands in the same run.

Planning and coding use the selected worktree as the primary repository. The agent sees the names of other enabled repositories and can look up files or committed history as needed. A profile can disable this access with `permission.external_directory: deny`. Only the primary worktree supports pending Git diffs and saved command outputs. A Bash command that selects another repository runs on a separate disposable copy.

### Distributing command sandboxes

For one daemon, use the usual Docker CLI configuration, such as `DOCKER_HOST`. For multiple hosts, create one [named Docker context](https://docs.docker.com/engine/manage-resources/contexts/) per dedicated engine. Use [authenticated TLS](https://docs.docker.com/engine/security/protect-access/) for remote connections. Preload the same command image on every engine. All engines in the pool must be trusted to receive the same repository snapshots and job inputs.

```dotenv
HARNESS_COMMAND_IMAGE=slackode-commands:local
HARNESS_DOCKER_CONTEXTS=sandbox-a,sandbox-b
```

For Compose, mount a dedicated Docker CLI configuration directory read-only into the bot and set `DOCKER_CONFIG` to its path inside the container. Include just the named contexts and their client credentials. Verify each with `docker --context sandbox-a info` from the bot environment.

The [bot](../src/agents/coding-sandbox.ts) rotates the first choice per command. An unreachable engine can be skipped before submission. The bot never resubmits the command to another host after a failed launch. Setting the pool overrides the ambient Docker context and host. Leave the variable unset to use a single daemon.

After a restart, only the recorded engine ID can confirm that a previous coding command has stopped. Keep that engine reachable during maintenance or its thread will stay blocked. The bot, scheduler, SQLite databases and Git worktrees still run on one host.

### Capabilities, tools and skills

The [worker](../harness/worker.py) builds the agent's capabilities on each turn. A capability can bundle tools with instructions or hooks. A tool is an action the model can call.

- `LocalWorkspace`, `FileSystem` and `RepoContext` provide checkout access, file operations and repository guidance. Git and optional Bash are individual tools that run through the bot.
- The [MCP broker](../src/agents/mcp.ts) supplies one capability per server with permitted methods, including memory and scheduling. In Q&A, each external server's admin instructions travel with those methods. The bot holds the credentials and checks access again on each call.
- `Skills` advertises permitted repository playbooks. The model calls `load_capability` to read a playbook's `SKILL.md` when needed. Enable skills on the repository for Q&A, planning and coding. Unattended jobs omit the catalog. Loading a skill grants no additional tool permissions.

Use the [Slack tool commands](../README.md#tool-management) to register an MCP server at runtime. The next message in an existing thread picks up the change. Disabling a server preserves its permissions. Removing it clears its grants and pending logins, even if another server later uses the same name.

The [MCP tests](../test/harness/mcp.test.ts) exercise registration through revocation in one thread and check Slack admin permissions and OAuth callbacks. They use simulated Slack events and local services. The [refresh test](../src/mcp/oauth-refresh.test.ts) also uses a local provider to check concurrent refresh and revocation.

### Repository guides

Harness reads the first eligible `AGENTS.md`, `CLAUDE.md` or `CONTEXT.md` per directory, starting at the checkout root. Nested guides follow accessed files. For other repositories, [guide discovery](../harness/repository_guides.py) starts when the agent reads a file. It labels each guide with the repository name and path and skips unchanged text already in the conversation. Profiles with read denials skip automatic discovery.

The [profile reader](../src/agents/guidance.ts) applies tool and path permissions, skill selection and step limits. The default is 50 model steps per turn. A profile can use `steps` or legacy `maxSteps`. For reasoning effort, `variant` takes precedence over `reasoningEffort`.

Set `HARNESS_PROFILE_MODELS=inherit` to run repository agents on the bot's configured model. For example, a Bedrock installation can use profiles written for Copilot. This keeps the agent's instructions, tool restrictions and step budget but ignores its model, sampling and effort overrides. Job model settings still apply independently. To honor profile model choices instead, leave the variable unset for same-provider models or list exact comma-separated `provider/model` destinations for cross-provider overrides.

Harness sets the current role and approval phase on each turn. Generated references and custom repository instructions live in `.agents/rules/`. The profile must allow reading these files.

### Container startup and repository refresh

Compose keeps the root filesystem read-only. On first boot Git clones into the empty `repo-cache` mount. If a nonempty directory has no Git metadata, inspect and preserve its contents before retrying.

Startup reconciles worktrees against the application database. If the checkout has lost its Git metadata but `.worktrees` survives, preserve it and repair the checkout before restarting. Repository refresh can advance the main checkout when all linked worktrees are verified suspended drafts. Active or unrecognized worktrees limit refresh to a fetch.

An isolated Compose test booted the image twice with a synthetic repository, simulated Slack and a local model. After the restart, the bot pulled a new commit, reused the previous tool result in a Harness follow-up and archived a synthetic legacy mapping. Both runs completed with external networking disabled.

### Coding draft recovery

Set `HARNESS_CODING_RECOVERY=1` and a stable encryption key before starting new coding sessions. Keep the registered repository URL aligned with the Git origin. After a restart, the original developer can use `code resume` in the original thread. The bot verifies the saved revision and returns to planning for fresh approval.

A matching worktree is reused. A missing worktree can be [restored](../src/agents/coding-drafts.ts) at the saved commit if available locally. If the surviving files differ, preserve local edits before investigating. A command still running on its original daemon blocks a replacement writer. Ending or cancelling a session discards its checkpoint.

A local transport test disconnected the Docker client during an active command. Recovery blocked a second writer both offline and after reconnecting, discarded the old output and allowed a retry after the original container exited. The [routing test](../test/harness/coding-sandbox.test.ts) uses two temporary contexts on one local daemon. A separate check used two simulated Docker API endpoints with mutual TLS and confirmed that only the owning engine was queried for container state. Multiple physical hosts remain unverified.

### Pull request recovery

The bot saves the local commit before pushing. After a failed push or an unconfirmed GitHub response, repeat `pr` or `done`. The [publisher](../src/coding-pr.ts) checks for an open PR on the same branch before creating a draft. A restored session keeps that branch once it has a publication commit. If the branch has diverged, inspect it before continuing. Recovery never force-pushes.

The [coding tests](../test/harness/coding.test.ts) pass the rendered buttons through Bolt and exercise a real local Git remote with a simulated GitHub CLI. A human button click in Slack and publication to a live GitHub repository remain unverified.

## Monitoring cost and quality

`stats --cost --all --week` groups estimated spend by engine and activity, including coding, helpers, scheduled jobs and context generation. `stats --quality` retains the Q&A and job denominator. Add `--model amazon-bedrock/us.anthropic.claude-opus-5-5` to isolate that profile. A completed model turn does not establish correct answers or delivery.

When a request lacks final usage, the reports keep measured spend and label a known subtotal as a **partial estimate**. A group with a partial or missing price has no cost per successful turn. Harness includes a completed conversation summary even if the following answer fails. Earlier records retain their original prices because the database lacks per-request usage for those turns.

### Opus cache duration

Bedrock Opus Q&A defaults to `HARNESS_OPUS_QA_CACHE=5m`. Hits refresh expiry. `mixed` keeps tool definitions and system instructions for one hour and messages for five minutes. `1h` extends both. `off` disables explicit checkpoints. A one-hour write costs more. `HARNESS_BEDROCK_CACHE=0` overrides the policy. Caching is independent of conversation retention.

### Opus comparison

In the original US Opus 5.5 evaluation at `61e5118`, 20 questions ran twice per engine. Both met all 40 required fact and evidence checks. Harness had two inaccurate extra details, giving 38/40 under stricter grading. The observed model usage yielded these estimates.

| Engine | Estimated total | Cost per required pass | Tool calls | Median latency |
| --- | ---: | ---: | ---: | ---: |
| OpenCode | $3.2906 | 8.23¢ | 198 | 18.24 s |
| Harness | $2.9156 | 7.29¢ | 232 | 17.10 s |

Harness cost 11.4% less in this sample. The largest tool-count difference was `grep` (98 Harness calls versus 62 OpenCode calls). Harness wrote 264,625 cache tokens and read 1,450,871, compared with 305,509 writes and 1,810,897 reads for OpenCode. The comparison predates subsequent changes and excludes infrastructure.

A separate serial retest used the same pinned source, two questions and two fresh conversations per question. The four Harness turns cost an estimated $0.3320. The corresponding original turns cost $0.3173 on Harness and $0.3511 on OpenCode. All four retest answers got the requested facts right. Neither timing answer repeated the unsupported extension limit. One scheduler answer incorrectly implied that every missed slot gets a separate skip record. The scheduler records the stored due slot and advances to a future time. The subsequent instructions to limit extra claims have local coverage only. This retest does not replace the original comparison.

Linear delivery across restarts, OAuth refresh with representative accounts and remote sandbox recovery remain unverified. The application still uses a single scheduler and local SQLite.

## Reusing the dispatcher

The [dispatcher](../src/agents/dispatch.ts) takes a verified origin and an agent definition with message, webhook, heartbeat or scheduled handlers. Its [tests](../src/agents/dispatch.test.ts) show conversation keys, duplicate suppression and skipping unchanged checks. Each transport owns authentication and supplies the trusted identity. The dispatcher does not start a webhook listener or clock on its own.
