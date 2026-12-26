"""Keep repository guidance scoped to authorized checkouts and visible history."""
from fnmatch import fnmatchcase
from pathlib import Path

from pydantic_ai.messages import ModelRequest, ToolResultSource, post_compaction_window
from pydantic_ai_harness import RepoContext
from pydantic_ai_harness.repo_context import ContextFilePart


GUIDE_NAMES = ("AGENTS.md", "CLAUDE.md", "CONTEXT.md")
GUIDE_LIMIT = 32_000


def guide_exclusions(request):
    # Automatic discovery is independent of FileSystem's per-path checks.
    if "read" in request.get("disabled", []) or any(
        not grant for _, grant in request.get("rules", {}).get("read", [])
    ):
        return None
    return (*request["exclusions"], ".venv", "venv", "site-packages")


def guide_file(directory):
    """Match RepoContext's precedence, including same-directory aliases between guides."""
    candidates = tuple(directory / name for name in GUIDE_NAMES)
    for candidate in candidates:
        try:
            target = candidate.resolve(strict=True)
        except FileNotFoundError:
            continue
        if target in candidates and not target.is_dir():
            return target
    return None


def repository_context(request):
    excluded = guide_exclusions(request)
    if excluded is None:
        return None
    try:
        guide = guide_file(Path(request["root"]).resolve())
        if guide and (not guide.is_file() or guide.stat().st_size > GUIDE_LIMIT):
            return None
    except (OSError, RuntimeError):
        return None
    # An explicit source supplies the root file as repository data at
    # reduced authority. Default discovery alone only mentions its path.
    return RepoContext(filenames=GUIDE_NAMES, extra_sources=(".",), walk_up=None,
                       nested_exclude=excluded, nested_max_chars=GUIDE_LIMIT)


class SecondaryGuides:
    """Direct FileSystem reads in another checkout don't emit the primary workspace's events."""

    def __init__(self, request):
        self.excluded = guide_exclusions(request)
        self.step = None

    def after_read(self, ctx, repo, root, path):
        relative = Path(path)
        if self.excluded is None or relative.is_absolute() or ".." in relative.parts:
            return
        try:
            root = Path(root).resolve()
            target = root / relative
            # A missing file can be a normal tool result. Never discover through links.
            if not target.is_file() or target.resolve() != target:
                return
        except (OSError, RuntimeError):
            return
        if self.step != ctx.run_step:
            # Rebuild from retained history after a restart or compaction. Calls in
            # the same step share the budget, including notes still in the queue.
            self.step = ctx.run_step
            notes = [part for msg in post_compaction_window(ctx.messages) if isinstance(msg, ModelRequest)
                     for part in msg.parts if isinstance(part, ContextFilePart)
                     and isinstance(part.source, ToolResultSource)]
            self.visible = {part.path: part.content for part in notes}
            self.remaining = GUIDE_LIMIT - sum(len(part.content) for part in notes)
        directory = root
        for component in ("", *relative.parent.parts):
            if any(fnmatchcase(component, pattern) for pattern in self.excluded):
                break
            directory /= component
            try:
                guide = guide_file(directory)
                if not guide or not guide.is_file() or guide.stat().st_size > GUIDE_LIMIT:
                    continue
                with guide.open("rb") as stream:
                    data = stream.read(GUIDE_LIMIT + 1)
            except (OSError, RuntimeError):
                continue
            label = f"{repo}:{guide.relative_to(root).as_posix()}"
            text = data.decode("utf-8", errors="replace").rstrip("\r\n")
            if not text or len(text) > self.remaining or self.visible.get(label) == text:
                continue
            source = ToolResultSource(tool_name="read_repo_file", tool_call_id=ctx.tool_call_id)
            ctx.enqueue(ContextFilePart(content=text, path=label, directory=str(directory), source=source))
            self.visible[label] = text
            self.remaining -= len(text)
