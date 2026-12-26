"""Apply OpenCode-style text patches to an approved worktree. Never invoke a shell."""
from collections.abc import Callable
import base64
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

from pydantic_ai import ModelRetry


def _update(original: bytes, hunks: list[str]) -> bytes:
    newline = "\r\n" if b"\r\n" in original else "\n"
    source = original.decode("utf-8").replace("\r\n", "\n").split("\n")
    if source[-1] == "":
        source.pop()
    output = []
    cursor = 0
    i = 0
    while i < len(hunks):
        if not hunks[i].startswith("@@"):
            raise ModelRetry("Begin each update hunk with @@ and prefix its lines with space, + or -.")
        anchor = hunks[i][2:].strip()
        i += 1
        if anchor:
            found = next((j for j in range(cursor, len(source)) if source[j].strip() == anchor), None)
            if found is None:
                raise ModelRetry("Hunk anchor not found. Read the current file before retrying.")
            output.extend(source[cursor:found + 1])
            cursor = found + 1
        before, after = [], []
        end = False
        while i < len(hunks) and not hunks[i].startswith("@@"):
            line = hunks[i]
            i += 1
            if line == "*** End of File":
                end = True
                break
            if not line or line[0] not in " +-":
                raise ModelRetry("Prefix context lines with a space, additions with + and removals with -.")
            if line[0] != "+":
                before.append(line[1:])
            if line[0] != "-":
                after.append(line[1:])
        if not before and not after:
            raise ModelRetry("Empty update hunk.")
        position = cursor if before or anchor else len(source)
        if before:
            last = len(source) - len(before)
            if end:
                position = last
            else:
                # Exact matching avoids silently applying a patch at a similar location.
                position = next((j for j in range(cursor, last + 1)
                                 if source[j] == before[0] and source[j:j + len(before)] == before), -1)
            if position < cursor or source[position:position + len(before)] != before:
                raise ModelRetry("Patch context did not match. Read the current file before retrying.")
        output.extend(source[cursor:position])
        output.extend(after)
        cursor = position + len(before)
    output.extend(source[cursor:])
    return (newline.join(output) + (newline if output and original.endswith(b"\n") else "")).encode()


def _replace(path: Path, content: tuple[bytes, int] | None):
    if content is None:
        path.unlink()
        return
    data, mode = content
    with NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        try:
            staged.write(data)
            staged.flush()
            os.fchmod(staged.fileno(), mode)
            os.replace(staged.name, path)
        finally:
            Path(staged.name).unlink(missing_ok=True)


def apply(text: str, check: Callable[[str, bool], Path]) -> str:
    """Validate all file operations and hunks before changing any files."""
    if "\x00" in text or len(text.encode()) > 1024 * 1024:
        raise ModelRetry("Use a text patch up to 1 MiB.")
    lines = text.replace("\r\n", "\n").strip().split("\n")
    if len(lines) < 3 or lines[0] != "*** Begin Patch" or lines[-1] != "*** End Patch":
        raise ModelRetry("Use *** Begin Patch, file operations and *** End Patch.")
    before, after = {}, {}
    claimed = set()
    size = 0

    def reserve(name, creating):
        nonlocal size
        path = check(name, creating)
        key = str(path).casefold()
        if (key in claimed or any(key.startswith(p + "/") or p.startswith(key + "/") for p in claimed)
                or len(claimed) >= 64):
            raise ModelRetry("Use at most 64 distinct, non-overlapping paths in one patch.")
        claimed.add(key)
        if creating:
            if path.exists():
                raise ModelRetry("The patch destination already exists.")
            before[path] = None
        else:
            if not path.is_file() or path.stat().st_nlink != 1:
                raise ModelRetry("Patch an existing, unlinked regular file.")
            info = path.stat()
            size += info.st_size
            if size > 8 * 1024 * 1024:
                raise ModelRetry("Patch fewer files at once. Source files exceed 8 MiB.")
            data = path.read_bytes()
            if b"\0" in data:
                raise ModelRetry("Only UTF-8 text files can be patched.")
            data.decode("utf-8")
            before[path] = (data, info.st_mode & 0o777)
        return path

    index = 1
    while index < len(lines) - 1:
        header = re.fullmatch(r"\*\*\* (Add|Delete|Update) File: (.+)", lines[index])
        if not header:
            raise ModelRetry("Expected an Add File, Delete File or Update File header.")
        operation, name = header.groups()
        path = reserve(name, operation == "Add")
        index += 1
        target = path
        if operation == "Update" and lines[index].startswith("*** Move to: "):
            target = reserve(lines[index].removeprefix("*** Move to: "), True)
            index += 1
        start = index
        while index < len(lines) - 1:
            if lines[index].startswith("*** ") and lines[index] != "*** End of File":
                break
            index += 1
        body = lines[start:index]
        if operation == "Add":
            if any(not line.startswith("+") for line in body):
                raise ModelRetry("Every added file line must begin with +.")
            after[path] = ("".join(line[1:] + "\n" for line in body).encode(), 0o644)
        elif operation == "Delete":
            if body:
                raise ModelRetry("A Delete File header takes no content.")
            after[path] = None
        else:
            if not body and target == path:
                raise ModelRetry("An Update File needs a hunk or Move to destination.")
            data, mode = before[path]
            after[target] = (_update(data, body) if body else data, mode)
            if target != path:
                after[path] = None

    _publish(before, after)
    return f"Patched {len(after)} paths."


def _publish(before, after):
    """Commit a validated group of file changes with best-effort rollback on I/O failure."""
    changed = []
    created_dirs = []
    try:
        for path, content in after.items():
            if content is not None:
                missing = []
                parent = path.parent
                while not parent.exists():
                    missing.append(parent)
                    parent = parent.parent
                for directory in reversed(missing):
                    directory.mkdir()
                    created_dirs.append(directory)
            _replace(path, content)
            changed.append(path)
    except OSError:
        for path in reversed(changed):
            _replace(path, before[path])
        for directory in reversed(created_dirs):
            directory.rmdir()
        raise


def command_outputs(names: list[str], check: Callable[[str], Path]):
    """Bind each output to a validated worktree path before the sandbox starts."""
    if not isinstance(names, list) or not 1 <= len(names) <= 64:
        raise ModelRetry("List between 1 and 64 exact output files.")
    claimed = set()
    before = {}
    size = 0
    limit = 8 * 1024 * 1024
    for name in names:
        if (not isinstance(name, str) or not name or name != Path(name).as_posix() or
                re.search(r"[\x00-\x1f\x7f\\]", name) or len(name.encode()) > 1024):
            raise ModelRetry("Use exact, relative file names for persist.")
        path = check(name)
        key = str(path).casefold()
        if key in claimed or any(key.startswith(p + "/") or p.startswith(key + "/") for p in claimed):
            raise ModelRetry("Use distinct, non-overlapping output paths.")
        claimed.add(key)
        if not path.exists():
            before[path] = None
            continue
        info = path.stat()
        size += info.st_size
        if not path.is_file() or info.st_nlink != 1 or size > limit:
            raise ModelRetry("Choose unlinked regular files up to 8 MiB combined.")
        before[path] = (path.read_bytes(), info.st_mode & 0o777)

    def save(outputs):
        if not isinstance(outputs, list) or len(outputs) != len(before):
            raise ModelRetry("Incomplete command output. No files saved.")
        after = {}
        total = 0
        for name, (path, old), encoded in zip(names, before.items(), outputs, strict=True):
            # The paths and contents can change while the command is running.
            if (check(name) != path or (old is None and path.exists()) or
                    (old is not None and (not path.is_file() or path.stat().st_nlink != 1 or
                     path.stat().st_size != len(old[0]) or path.stat().st_mode & 0o777 != old[1] or
                     path.read_bytes() != old[0]))):
                raise ModelRetry("A destination changed while Bash ran. Check the worktree and retry.")
            data = base64.b64decode(encoded, validate=True)
            total += len(data)
            if total > limit:
                raise ModelRetry("Command outputs exceed 8 MiB.")
            if old is None or data != old[0]:
                after[path] = (data, old[1] if old else 0o644)
        _publish(before, after)
        return [name for name, path in zip(names, before, strict=True) if path in after]

    return save
