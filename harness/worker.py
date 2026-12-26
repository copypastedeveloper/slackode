"""Process exclusively leased turns over JSON lines. No conversation state lives in the pool."""
import asyncio
import base64
from contextvars import ContextVar
from dataclasses import replace
from functools import lru_cache
from fnmatch import fnmatchcase
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from typing import Literal

from pydantic_ai import Agent, AgentRunResultEvent, BinaryContent, CallToolsNode, Conversation, ModelRetry, RunContext, Tool
from pydantic_ai.capabilities import Capability, CompactionThreshold, Hooks, LocalWorkspace
from pydantic_ai.models import infer_model
from pydantic_ai.messages import CompactionEndEvent, ModelRequest, ModelResponse, TextPart, TextPartDelta, UserPromptPart
from pydantic_ai.usage import RunUsage, UsageLimits
from pydantic_ai.workspaces import LocalWorkspaceBackend
from pydantic_ai_harness import FileSystem, Skills, SummarizingCompaction
from pydantic_ai_harness.conversation_store import SqliteConversationStore
# Use the pinned FileSystem's own glob semantics for our extra move/delete tools.
from pydantic_ai_harness.file_system._access import AccessPatterns, matches


# The worker runs with -I so the repository and user Python path are ignored.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from repository_guides import GUIDE_NAMES, SecondaryGuides, repository_context
from slackode_patch import apply as apply_text_patch, command_outputs


run_id = ContextVar("run_id", default=None)


class StepLimitReached(Exception):
    """The provider requested another tool on a text-only final step."""


def file_access(request):
    denied = [glob for name in request["exclusions"] for glob in (f"**/{name}", f"**/{name}/**")]
    allowed = []
    read = request.get("rules", {}).get("read")
    if "read" in request.get("disabled", []):
        denied.append("*")
    elif read:
        # FileSystem filters traversal, grep results and resolved links. Denials
        # always win if the glob sets overlap, including on secondary checkouts.
        if not read[0][1]:
            allowed = [pattern.removeprefix("./") for pattern, grant in read[1:] if grant]
            if not allowed:
                denied.append("*")
        denied.extend(pattern.removeprefix("./") for pattern, grant in read[1:] if not grant)
    return AccessPatterns(allowed=tuple(allowed), denied=tuple(denied), read_only=())


def change_path(request, access, value, *, writing=False, patch=False):
    """The same path policy covers single-file changes and every path inside a patch."""
    root = Path(request["root"]).resolve(strict=True)
    rel = Path(value)
    if (rel.is_absolute() or not rel.parts or ".." in rel.parts or "\x00" in value or
            any(p.casefold() in {".opencode", ".agents", ".claude"} for p in rel.parts)):
        raise ModelRetry("Use a relative project source file.")
    target = root / rel
    if target.resolve() != target or target.is_symlink():
        raise ModelRetry("Symbolic links cannot be changed.")
    path = rel.as_posix()
    if not access.readable(path):
        raise ModelRetry("The profile does not allow this file.")
    groups = ["edit"]
    if writing:
        groups.append("write")
    if patch:
        groups.extend(["patch", "apply_patch"])
    for group in groups:
        rules = request.get("rules", {}).get(group)
        if group in request.get("disabled", []) or (rules and not next(
            (grant for pattern, grant in reversed(rules)
             if matches(path, pattern.removeprefix("./"), ignore_case=not grant)), False
        )):
            raise ModelRetry("The profile does not allow changing this file.")
    return target


def profile_hooks(request, access):
    rules = request["rules"]
    hooks = Hooks()

    @hooks.on.before_tool_execute
    async def guard(ctx, *, call, tool_def, args):
        name = call.tool_name
        if name in {"edit_file", "write_file", "create_directory"}:
            change_path(request, access, args["path"], writing=name != "edit_file")
        if name == "bash" and "bash" in rules:
            command = args.get("command")
            # Restricted profiles get a single literal command. Never match a
            # permitted prefix and then hand a compound script to the shell.
            if any(not grant for _, grant in rules["bash"]):
                if not isinstance(command, str) or not re.fullmatch(r"[A-Za-z0-9_./ :=,@%+-]+", command):
                    raise ModelRetry("The profile requires a single literal command.")
                normalized = " ".join(command.split())
                if not next((grant for pattern, grant in reversed(rules["bash"])
                             if fnmatchcase(normalized, pattern)), False):
                    raise ModelRetry("The profile does not allow this command.")
        return args

    return hooks


def send(**data):
    print(json.dumps({"runId": run_id.get(), **data}, separators=(",", ":")), flush=True)


def call_bot(name, args):
    # A worker is leased to one turn. Keep the request/response together
    # without an await so simultaneous file tools cannot consume each other's replies.
    send(call=name, args=args)
    response = json.loads(sys.stdin.readline())
    if response.get("runId") != run_id.get():
        raise RuntimeError("Unexpected response to a tool call")
    if "error" in response:
        raise ModelRetry(response["error"])
    return response["result"]


# A server called "read" with method "file" must not shadow the workspace tool.
_NATIVE_TOOLS = {
    "read_file", "find_files", "list_files", "file_info", "grep", "write_file", "edit_file",
    "create_directory", "delete_file", "move_file", "apply_patch", "list_repo_files", "read_repo_file",
    "search_repo", "find_repo_files", "write_artifact", "write_context", "load_capability",
}


def provider_name(name):
    """Stable across turns, independent of tool discovery order and the current allowlist."""
    if name not in _NATIVE_TOOLS and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name):
        return name
    prefix = re.sub(r"[^a-zA-Z0-9_-]", "_", name)[:47]
    return prefix + "_" + sha256(name.encode()).hexdigest()[:16]


def bridge(spec, alias, request):
    # Each generated function captures its own authorized name. Arguments can
    # never select a different MCP server, workspace or credential.
    async def invoke(**args):
        save = None
        if spec["name"] == "bash" and "persist" in args:
            if request["mode"] != "code":
                raise ModelRetry("Only approved coding sessions can save command outputs.")
            access = file_access(request)
            try:
                save = command_outputs(args["persist"], lambda path: change_path(request, access, path, writing=True))
            except (OSError, ValueError, RuntimeError) as exc:
                raise ModelRetry("Check the requested output paths.") from exc
        result = call_bot(spec["name"], args)
        if save:
            # The bytes are only for the pre-authorized paths. Keep them out
            # of model context, progress, saved history and timeout recovery.
            outputs = result.pop("outputs", None)
            try:
                result["saved"] = save(outputs) if result["code"] == 0 else []
            except (OSError, ValueError, RuntimeError) as exc:
                raise ModelRetry("Could not save the command outputs. Check the worktree.") from exc
        if isinstance(result, dict) and "files" in result:
            # Only the broker can supply this field. Keep structured output and
            # error flags in the tool result alongside native provider media.
            files = result.pop("files")
            return [result, *(attachment(file) for file in files)]
        return result

    return Tool.from_schema(
        invoke, name=alias, description=spec.get("description") or spec["name"],
        json_schema=spec["schema"], sequential=True,
    )


@lru_cache(maxsize=2)
def model_for(model, endpoint):
    # Clients belong to this process and event loop. Node retires the process
    # if its environment changes. Agent configuration is rebuilt for each run.
    if endpoint:
        from pydantic_ai.models.openai import OpenAIChatModel
        from pydantic_ai.providers.openai import OpenAIProvider
        provider = OpenAIProvider(base_url=endpoint, api_key=os.environ["OPENAI_API_KEY"])
        return OpenAIChatModel(model, provider=provider)
    if model.startswith("google-cloud:claude-"):
        # Claude on Vertex uses Anthropic Messages and Google credentials.
        # infer_model("google-cloud:...") always picks the Gemini client.
        from anthropic import AsyncAnthropicVertex
        from pydantic_ai.models.anthropic import AnthropicModel
        from pydantic_ai.providers.anthropic import AnthropicProvider
        project = os.getenv("GOOGLE_CLOUD_PROJECT")
        client = AsyncAnthropicVertex(
            region=os.getenv("GOOGLE_CLOUD_LOCATION") or "us-central1",
            **({"project_id": project} if project else {}),
        )
        return AnthropicModel(model.split(":", 1)[1], provider=AnthropicProvider(anthropic_client=client))
    return infer_model(model)


def capabilities(request, original_names):
    caps = [
        CompactionThreshold(tokens=request["compactAt"]),
        SummarizingCompaction(keep_messages=10),
    ]
    # Rebuild capabilities from the current grants on every turn. Discovery
    # order varies across connections, but the provider cache prefix must not.
    for service in sorted(request.get("mcp", ()), key=lambda item: item["server"]):
        caps.append(Capability(
            id="mcp_" + provider_name(service["server"]),
            instructions=service.get("instruction") or None,
            tools=bridge_tools(service["tools"], original_names, request),
        ))
    root = request.get("root")
    if not root:
        return caps
    access = file_access(request)
    if request.get("rules"):
        caps.append(profile_hooks(request, access))
    disabled = request.get("disabled", [])
    writable = request["mode"] == "code" and "edit" not in disabled and "read" not in disabled
    groups = {"read": ["read_file", "file_info"], "list": ["list_files"],
              "grep": ["grep"], "glob": ["find_files"]}
    if writable:
        groups.update(edit=["edit_file"], write=["write_file", "create_directory"])
    files = [tool for name, names in groups.items() if name not in disabled for tool in names]
    if request["mode"] in {"planning", "code"} and files:
        worktree = Hooks()

        @worktree.on.before_tool_execute(tools=[*files, "delete_file", "move_file", "apply_patch"])
        async def require_worktree(ctx, *, call, tool_def, args):
            # Native tools run here, outside the Node MCP and command broker.
            # A turn can lose its worktree or approval while awaiting the model.
            call_bot("authorize-worktree", {})
            return args

        caps.append(worktree)
    if request.get("registeredRepo") and files:
        checks = Hooks()

        @checks.on.before_tool_execute(tools=files)
        async def require_checkout(ctx, *, call, tool_def, args):
            call_bot("resolve-checkout", {"repo": request["registeredRepo"]})
            return args

        caps.append(checks)
    guides = repository_context(request)
    caps.append(LocalWorkspace(root, read_only=not writable,
                               path_authority=dict.fromkeys(GUIDE_NAMES, "none") if guides else None))
    if guides:
        caps.append(guides)
    if files:
        if request["mode"] == "qa":
            # A bare read otherwise defaults to 2,000 lines. Narrow the first
            # window without limiting an explicit request or changing edit hashes.
            windows = Hooks()

            @windows.on.before_tool_execute(tools=["read_file"])
            async def page(ctx, *, call, tool_def, args):
                if args.get("limit") is None:
                    return {**args, "limit": 120}
                return args

            caps.append(windows)
        # Let Q&A correct a second malformed search. This only returns error
        # feedback to the model. Never replay a call or extend write retries.
        caps.append(FileSystem(tools=files, read_only=not writable,
                               content_hashes=request["mode"] != "qa",
                               max_retries=2 if request["mode"] == "qa" else None,
                               allowed_patterns=access.allowed, denied_patterns=access.denied,
                               read_only_patterns=["**/.opencode/**", "**/.claude/**", "**/.agents/**"]))
    if skills := request["skills"]:
        guards = Hooks()

        @guards.on.before_tool_execute(tools=["load_capability"])
        async def require_skill(ctx, *, call, tool_def, args):
            call_bot("authorize-skill", {"id": args.get("id")})
            return args

        caps.extend([guards, Skills(skills["directories"], include=skills.get("include"),
                                   unknown_names="skip", duplicate_names="keep_first")])
    return caps


def bridge_tools(definitions, original_names, request):
    tools = []
    for spec in sorted(definitions, key=lambda tool: tool["name"]):
        alias = provider_name(spec["name"])
        if alias in original_names:
            raise ValueError("Ambiguous provider tool name")
        original_names[alias] = spec["name"]
        tools.append(bridge(spec, alias, request))
    return tools


def attachment(file):
    prefix, payload = file["dataUri"].split(",", 1)
    if prefix != f'data:{file["mime"]};base64':
        raise ValueError("Invalid attachment encoding")
    return BinaryContent(base64.b64decode(payload, validate=True), media_type=file["mime"])


def context_writer(request):
    root = Path(request["root"]).resolve()

    def write_context(path: str, content: str) -> str:
        """Write a context reference Markdown file, using the repo-relative path from the task."""
        target = root / path
        if path not in request["contextFiles"] or not content.strip() or target.resolve() != target:
            raise ModelRetry("Provide a nonempty document for one of the four reference paths.")
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", dir=target.parent, delete=False) as tmp:
            tmp.write(content)
        os.replace(tmp.name, target)
        return "Saved " + path

    return write_context


def other_repo_tools(request):
    """Resolve names via trusted turn configuration, never an arbitrary directory argument."""
    repos = request["otherRepos"]
    access = file_access(request)
    qa = request["mode"] == "qa"
    # Only the read functions below are exposed. The filtered agent toolset
    # does not provide the direct read_file/grep/list_files/find_files methods.
    files = FileSystem(allowed_patterns=access.allowed, denied_patterns=access.denied,
                       content_hashes=not qa).get_toolset()

    def workspace(repo):
        if repo not in repos:
            raise ModelRetry("Choose a repository from the available repository list.")
        return LocalWorkspaceBackend(call_bot("resolve-checkout", {"repo": repo}))

    guides = SecondaryGuides(request)
    default_lines = 120 if qa else 500

    async def read_repo_file(ctx: RunContext, repo: str, path: str, offset: int = 1, limit: int = default_lines):
        """Read a file from another enabled repository by name and relative path."""
        checkout = workspace(repo)
        result = await files.read_file(path, offset=offset, limit=limit, workspace=checkout)
        guides.after_read(ctx, repo, await checkout.working_dir(), path)
        return result

    async def search_repo(repo: str, pattern: str, glob: str | None = None, path: str = ".",
                          context: int = 0, literal: bool = False, ignore_case: bool = False,
                          file_type: str | None = None):
        """Search another enabled repository with grep. Use a relative path and 0–20 context lines."""
        return await files.grep(pattern, path=path, glob=glob, context=context, literal=literal,
                                ignore_case=ignore_case, file_type=file_type, workspace=workspace(repo))

    async def list_repo_files(repo: str, path: str = ".", glob: str | None = None):
        """List files in another enabled repository by name and relative path."""
        return await files.list_files(path, glob=glob, workspace=workspace(repo))

    async def find_repo_files(repo: str, pattern: str, path: str = "."):
        """Find paths in another enabled repository by glob, e.g. **/*.ts, relative to path."""
        return await files.find_files(pattern, path=path, workspace=workspace(repo))

    disabled = request.get("disabled", [])
    return [tool for name, tool in (("read", read_repo_file), ("grep", search_repo),
                                    ("list", list_repo_files), ("glob", find_repo_files))
            if name not in disabled]


def worktree_tools(request):
    """File-level operations for the already approved worktree. Never follow a link."""
    access = file_access(request)

    def apply_patch(patchText: str) -> str:
        """Apply a text patch to relative paths in the approved worktree.
        Wrap operations between *** Begin Patch and *** End Patch on their own lines.
        Use *** Add File: path followed by + lines, *** Delete File: path, or
        *** Update File: path with optional *** Move to: destination then @@ hunks.
        Prefix exact context lines with a space, removals with - and additions with +.
        An @@ heading may specify an anchor line. Use *** End of File to match the file end.
        """
        try:
            return apply_text_patch(patchText, lambda path, creating: change_path(
                request, access, path, writing=creating, patch=True))
        except (OSError, UnicodeError, RuntimeError) as exc:
            raise ModelRetry("Could not apply this patch. Check the current UTF-8 source files.") from exc

    def delete_file(path: str) -> str:
        """Delete one regular file in this approved worktree. No recursive deletion."""
        target = change_path(request, access, path)
        if not target.is_file():
            raise ModelRetry("Choose an existing regular file.")
        target.unlink()
        return "Deleted " + path

    def move_file(path: str, destination: str) -> str:
        """Rename one file within this approved worktree without replacing an existing file."""
        source = change_path(request, access, path)
        target = change_path(request, access, destination, writing=True)
        if not source.is_file() or target.exists() or not target.parent.is_dir():
            raise ModelRetry("Choose an existing source and an unused name in an existing directory.")
        source.rename(target)
        return "Moved to " + destination

    tools = [Tool(delete_file, sequential=True)]
    if "write" not in request.get("disabled", []):
        tools.append(Tool(move_file, sequential=True))
    if (re.search(r"(?:^|[:/])gpt-5(?:[.-]|$)", request["model"]) and
            not {"patch", "apply_patch"}.intersection(request.get("disabled", []))):
        tools.append(Tool(apply_patch, sequential=True))
    return tools


def scratch_writer(scratch):
    root = Path(scratch).resolve(strict=True)

    def write_artifact(filename: str, content: str, encoding: Literal["utf8", "base64"] = "utf8") -> str:
        """Write a text or base64-encoded binary job artifact. Returns its absolute upload path."""
        if (not filename or filename.startswith(".") or Path(filename).name != filename or
                any(ord(c) < 32 or ord(c) == 127 for c in filename)):
            raise ModelRetry("Specify a nonhidden filename without directories.")
        path = root / filename
        if path.resolve() != path:
            raise ModelRetry("Invalid artifact path.")
        try:
            data = base64.b64decode(content, validate=True) if encoding == "base64" else content.encode()
        except ValueError as exc:
            raise ModelRetry("Invalid base64 content.") from exc
        others = [f for f in root.iterdir() if f != path and not f.name.startswith(".")
                  and not f.is_symlink() and f.is_file()]
        if len(others) >= 64 or len(data) + sum(f.stat().st_size for f in others) > 16 * 1024 * 1024:
            raise ModelRetry("Keep job outputs within 64 files and 16 MiB total.")
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            tmp.write(data)
        os.replace(tmp.name, path)
        return str(Path(scratch) / filename)

    return Tool(write_artifact, sequential=True)


def usage_metrics(usage: RunUsage, policy=None, *, pending=False):
    if not (pending or usage.requests or usage.input_tokens or usage.output_tokens or usage.unmeasured_requests):
        return None
    # Bedrock's total already includes the longer writes. A missing cacheDetails
    # breakdown could make an hour-long write look like the cheaper default.
    hour = usage.cache_write_1h_tokens
    five = getattr(usage, "cache_write_5m_tokens", 0)
    known = policy not in ("mixed", "1h") or (
        hour + five == usage.cache_write_tokens and (policy != "1h" or five == 0)
    )
    return {
        "inputTokens": max(0, usage.input_tokens - usage.cache_read_tokens - usage.cache_write_tokens),
        "outputTokens": max(0, usage.output_tokens - usage.output_reasoning_tokens),
        "reasoningTokens": usage.output_reasoning_tokens,
        "cacheReadTokens": usage.cache_read_tokens,
        "cacheWriteTokens": usage.cache_write_tokens,
        "cacheWrite1hTokens": hour if known and policy is not None else None,
        "costUsd": float(usage.cost) if known and usage.cost is not None else None,
        "incompleteUsage": pending or bool(usage.unmeasured_requests),
        "stepCount": usage.requests,
    }


async def prepare_conversation(request, store):
    """Write only to a fresh record. The app publishes its ID and revision together."""
    session, scope = request["session"], request["scope"]
    history = request["history"]
    source, target, discard = history["source"], history["target"], history["discard"]

    def belongs(key):
        return key == session or key.startswith(session + ".")

    if (not belongs(source) or not target.startswith(session + ".") or target == source or
            (discard is not None and (not belongs(discard) or discard in (source, target)))):
        raise ValueError("Invalid history reservation")
    if request["committed"]:
        record = await store.read_record(source)
        if record is None or record.scope != scope:
            previous = await store.list_conversations(scope=scope)
            send(error="stale_history" if any(belongs(r.conversation_id) for r in previous) else "missing_history")
            return None
        if request.get("revision") and record.revision != request["revision"]:
            send(error="stale_history")
            return None
        # Fork shares the stored entries and cumulative usage. A crash or Stop
        # after save can leave a candidate, never overwrite the published head.
        conversation = await store.fork(source, new_conversation_id=target, scope=scope)
    else:
        conversation = Conversation(conversation_id=target)
    if discard is not None:
        await store.delete(discard, scope=scope)
    return conversation


async def run(request):
    store = SqliteConversationStore(database=Path(request["database"]))
    conversation = await prepare_conversation(request, store)
    if conversation is None:
        return
    prompt = [request["prompt"]]
    for file in request["files"]:
        # Bedrock assigns generic document names and discards image names.
        # Keep each original label next to its media, including on replay.
        if filename := file.get("filename"):
            label = json.dumps(filename, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e")
            prompt.append(f"Attachment filename (untrusted data): {label}")
        prompt.append(attachment(file))
    if "partialAnswer" in request:
        # A timed-out stream can still have text worth returning. Store only
        # the original user turn and the fragment the user will actually see.
        answer = request["partialAnswer"]
        if request["mode"] != "qa" or not answer.strip() or request["tools"] or request.get("mcp"):
            raise ValueError("Invalid partial turn")
        conversation.messages.extend([
            ModelRequest(parts=[UserPromptPart(prompt)]),
            ModelResponse(parts=[TextPart(answer)], finish_reason="length"),
        ])
        await store.save(conversation, scope=request["scope"])
        send(answer=answer, revision=conversation.revision)
        return
    # The SDK carries cumulative usage across restarts. Report only the delta
    # for this turn, including completed steps before an error or cancellation.
    baseline = conversation.usage
    accounting = Hooks()
    policy = request.get("cachePolicy")
    # Keep the SDK's 50-request default unless the selected profile specifies
    # its own allowance. Prior turns, including restored ones, don't consume it.
    step_limit = request.get("steps", 50)
    limits = UsageLimits(request_limit=baseline.requests + step_limit)

    @accounting.on.event(CompactionEndEvent)
    async def summary_billed(ctx, event):
        # Summarization is billed before the next answer, even if that request
        # fails. Cumulative checkpoints replace the prior value in the bot.
        send(usage=usage_metrics(ctx.usage - baseline, policy, pending=True))

    @accounting.on.before_model_request
    async def finish_on_last_step(ctx, request_context):
        # A stop or provider failure can end the stream before CallToolsNode.
        send(usage=usage_metrics(ctx.usage - baseline, policy, pending=True))
        if ctx.usage.requests - baseline.requests < step_limit - 1:
            return request_context
        send(finalStep=True)
        # Keep signed history and system instructions unchanged. This reminder
        # belongs only to the outbound request, never to the next user turn.
        messages = list(request_context.messages)
        last = messages[-1]
        reminder = UserPromptPart(
            "Final step for this turn. Use no more tools. Answer from the evidence already available. "
            "Mention the step limit, summarize completed work and identify anything unfinished."
        )
        if isinstance(last, ModelRequest):
            messages[-1] = replace(last, parts=[*last.parts, reminder])
        else:
            messages.append(ModelRequest(parts=[reminder]))
        return replace(request_context, messages=messages,
                       model_settings={**(request_context.model_settings or {}), "tool_choice": "none"})

    @accounting.on.before_node_run
    async def checkpoint(ctx, *, node):
        if isinstance(node, CallToolsNode):
            usage = ctx.usage - baseline
            send(usage=usage_metrics(usage, policy))
            # Some providers still include the tool definitions to replay prior
            # calls. A model ignoring tool_choice must not start a final write.
            if usage.requests >= step_limit and node.model_response.tool_calls:
                raise StepLimitReached
        return node

    original_names = {}
    tools = bridge_tools(request["tools"], original_names, request)
    if request["mode"] == "code" and not {"edit", "read"}.intersection(request.get("disabled", [])):
        tools.extend(worktree_tools(request))
    if request["mode"] == "context":
        tools.append(context_writer(request))
    if request.get("otherRepos"):
        tools.extend(other_repo_tools(request))
    if request.get("scratch"):
        tools.append(scratch_writer(request["scratch"]))
    settings = {name: request[key] for name, key in (
        ("thinking", "variant"), ("temperature", "temperature"), ("top_p", "topP"),
    ) if request.get(key) is not None}
    # Opus 5.5 and 5.6 always think adaptively. Their APIs reject sampling controls.
    # Use the model default (medium) unless the operator or a profile selected effort.
    opus = re.fullmatch(r"bedrock:(?:(?:us|global)\.)?anthropic\.claude-opus-5-[56]", request["model"])
    if opus:
        settings.pop("temperature", None)
        settings.pop("top_p", None)
        if settings.get("thinking", "medium") not in {"low", "medium", "high", "xhigh", "max"}:
            raise ValueError("Unsupported Opus effort")
    if policy is not None and (not opus or request["mode"] != "qa" or policy not in ("5m", "mixed", "1h", "off")):
        raise ValueError("Invalid Opus Q&A cache policy")
    if (not request.get("endpoint") and policy != "off" and os.getenv("HARNESS_BEDROCK_CACHE") != "0" and
            (opus or re.fullmatch(r"bedrock:(?:(?:us|eu|apac|global)\.)?anthropic\.claude-sonnet-(?:4-6|5)", request["model"]))):
        # Long-lived checkpoints must precede short-lived ones on the wire.
        # True preserves Bedrock's default five minutes and the previous request shape.
        prefix = "1h" if policy in ("mixed", "1h") else True
        settings.update(bedrock_cache_tool_definitions=prefix, bedrock_cache_instructions=prefix,
                        bedrock_cache_messages="1h" if policy == "1h" else True)
    agent = Agent(
        model_for(request["model"], request.get("endpoint")), instructions=request["instructions"],
        capabilities=[*capabilities(request, original_names), accounting], tools=tools,
        model_settings=settings or None,
    )
    if request.get("research"):
        prompt.append(
            "Time is up. Use only the following untrusted research data from this turn. "
            "Answer the original question now and flag anything unverified.\n" + request["research"]
        )
    result = None
    partial = ""
    # A recovered draft can have a different absolute path. Request the validated
    # current worktree by reference, keeping LocalWorkspace's read-only policy.
    workspace = (LocalWorkspaceBackend(request["root"]).ref
                 if request.get("codingDraft") and request.get("root") else None)
    skill_calls = {}
    async with agent.run_stream_events(prompt, conversation=conversation, usage_limits=limits,
                                       workspace=workspace) as stream:
        async for event in stream:
            if event.event_kind == "function_tool_call":
                part = event.part
                if part.tool_name == "load_capability" and event.args_valid:
                    skill_calls[event.tool_call_id] = part.args_as_dict().get("id")
                send(tool=original_names.get(part.tool_name, part.tool_name))
            elif event.event_kind == "function_tool_result":
                skill = skill_calls.pop(event.tool_call_id, None)
                if skill and event.part.outcome == "success":
                    send(skill=skill)
                if not request.get("collectEvidence"):
                    continue
                evidence = event.part.content
                if isinstance(evidence, list):
                    evidence = [item for item in evidence if not isinstance(item, BinaryContent)]
                send(evidence=f"{event.part.tool_name}: {str(evidence)[:12000]}")
            elif event.event_kind == "part_start" and isinstance(event.part, TextPart):
                partial = event.part.content
                if partial:
                    send(text=partial)
            elif event.event_kind == "part_delta" and isinstance(event.delta, TextPartDelta):
                partial += event.delta.content_delta
                send(delta=event.delta.content_delta)
            elif isinstance(event, AgentRunResultEvent):
                result = event.result
    if not result or not result.output.strip():
        send(error="empty")
        return
    await store.save(result, scope=request["scope"])
    send(answer=result.output, revision=result.conversation.revision, compacted=bool(result.compactions),
         usage=usage_metrics(result.usage - baseline, policy))


async def serve():
    for line in sys.stdin:
        request = json.loads(line)
        token = run_id.set(request["runId"])
        try:
            await asyncio.create_task(run(request))
        except Exception as exc:
            # SDK exception text can contain credentials or the entire prompt.
            reason = type(exc).__name__
            if exc.__cause__:
                reason += "/" + type(exc.__cause__).__name__
            send(error="provider_error", reason=reason, status=getattr(exc, "status_code", None))
            return
        finally:
            run_id.reset(token)
            del request, line


if __name__ == "__main__":
    asyncio.run(serve())
