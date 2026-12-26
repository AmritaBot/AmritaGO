"""Bounded turn snapshots. Never run project commands, read Git objects or mutate the index."""

from __future__ import annotations

import asyncio
import difflib
import hashlib
import json
import os
import re
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from amrita_sense.logging import logger

from app.core.config import PATHS
from app.core.settings import load_settings
from app.core.storage import write_json_sync
from app.core.workspaces import tool_workspace
from app.runtime.references import _ignored, _permitted, _read, _redact, _Rules, _rules
from app.runtime.sessions import get_meta, meta_path

_FILE_LIMIT = 128 * 1024
_SCAN_LIMIT = 12 * 1024 * 1024
_LOG_LIMIT = 2 * 1024 * 1024
_MAX_FILES = 5000
_MAX_DIFF = 96 * 1024
_ID = re.compile(r"[a-f0-9]{32}")
_SECRET = re.compile(
    r"(?i)(?:token|secret|password|passwd|authorization|credential|api[_-]?key|private[_-]?key)"
    r"[\"']?\s*[:=]|://[^\s/]+:[^\s/]+@|-----BEGIN .*PRIVATE KEY|<pwd\b|[\w+/=-]{64,}"
)
_PRIVATE_NAME = re.compile(
    r"(?i)(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|id_dsa|id_ecdsa)(?:[._-]|$)"
)


@dataclass
class Entry:
    metadata: tuple[int, int, int]
    content: bytes | None
    reason: str = ""


@dataclass
class Snapshot:
    root: Path
    identity: tuple[int, int]
    files: dict[str, Entry] = field(default_factory=dict)
    partial: bool = False
    ignores: dict[str, bytes] = field(default_factory=dict)

    @property
    def scope(self) -> str:
        return _scope(self.root, self.identity)


def _scope(root: Path, identity: tuple[int, int]) -> str:
    return hashlib.sha256(os.fsencode(root) + str(identity).encode()).hexdigest()


def _identity(root: Path) -> tuple[int, int]:
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or root.resolve(strict=True) != root:
        raise ValueError("workspace moved")
    return info.st_dev, info.st_ino


def _scan(root: Path) -> Snapshot:
    result = Snapshot(root, _identity(root))
    data = PATHS.data.resolve()
    if root.is_relative_to(data):
        raise ValueError("private data directory")
    pending: list[tuple[Path, _Rules]] = [(root, [])]
    remaining = _SCAN_LIMIT
    visits = 0
    deadline = time.monotonic() + 1.5
    while pending:
        directory, inherited = pending.pop()
        try:
            if directory.resolve(strict=True) != directory:
                result.partial = True
                continue
            rules = _rules(root, directory, inherited)
            if rules is not inherited:
                result.ignores[str(directory)] = hashlib.sha256(
                    _read(root, directory / ".gitignore", _FILE_LIMIT)
                ).digest()
            with os.scandir(directory) as children:
                for child in children:
                    visits += 1
                    if (
                        visits > 20000
                        or len(result.files) >= _MAX_FILES
                        or time.monotonic() > deadline
                    ):
                        result.partial = True
                        return result
                    if not _permitted(child.name) or child.is_symlink():
                        continue
                    path = directory / child.name
                    is_dir = child.is_dir(follow_symlinks=False)
                    if path == data or _ignored(path, is_dir, rules):
                        continue
                    if is_dir:
                        pending.append((path, rules))
                        continue
                    info = child.stat(follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        continue
                    name = path.relative_to(root).as_posix()
                    if len(name) > 512:
                        result.partial = True
                        continue
                    metadata = info.st_size, info.st_mtime_ns, info.st_ino
                    if _PRIVATE_NAME.search(name.replace("/", ".")):
                        result.files[name] = Entry(metadata, None, "敏感路径")
                        continue
                    if info.st_size > min(remaining, _FILE_LIMIT):
                        result.files[name] = Entry(metadata, None, "超出预览大小限制")
                        continue
                    raw = _read(root, path, min(remaining, _FILE_LIMIT) + 1)
                    if len(raw) != info.st_size:
                        result.partial = True
                        continue
                    remaining -= len(raw)
                    result.files[name] = Entry(metadata, raw)
        except (OSError, ValueError, RuntimeError):
            result.partial = True
    return result


def _diff(name: str, before: Entry | None, after: Entry | None) -> dict[str, Any]:
    change: dict[str, Any] = {
        "path": name,
        "kind": "A" if before is None else "D" if after is None else "M",
    }
    sides: list[list[str]] = []
    for entry in (before, after):
        if entry is None:
            sides.append([])
            continue
        if entry.content is None:
            return {**change, "reason": entry.reason}
        try:
            text = entry.content.decode("utf-8")
        except UnicodeDecodeError:
            return {**change, "reason": "二进制或非 UTF-8 文件"}
        if re.search(r"[\x00-\x08\x0b\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]", text):
            return {**change, "reason": "二进制或包含控制字符"}
        if _SECRET.search(text) or _redact(text) != text:
            return {**change, "reason": "可能包含敏感信息"}
        lines = text.splitlines(keepends=True)
        if len(lines) > 2500 or any(len(line) > 1500 for line in lines):
            return {**change, "reason": "超出预览行数或行宽限制"}
        sides.append(lines)
    lines = list(difflib.unified_diff(sides[0], sides[1], n=2))[2:]
    if sum(map(len, lines)) > _MAX_DIFF:
        return {**change, "reason": "差异过大"}
    return {
        **change,
        "added": sum(line.startswith("+") for line in lines),
        "removed": sum(line.startswith("-") for line in lines),
        "diff": [line.rstrip("\r\n") if line.endswith("\n") else line + " ⏎̸" for line in lines],
    }


def _compare(before: Snapshot, after: Snapshot) -> dict[str, Any]:
    if before.scope != after.scope:
        raise ValueError("workspace replaced")
    files = []
    partial = before.partial or after.partial
    budget = _MAX_DIFF
    deadline = time.monotonic() + 0.75
    for name in sorted(before.files.keys() | after.files.keys()):
        old, new = before.files.get(name), after.files.get(name)
        if old and new:
            if old.content is None or new.content is None:
                if old.metadata == new.metadata:
                    continue
            elif old.content == new.content:
                continue
        # Missing from a partial scan, newly ignored, or replaced by a link is not a deletion.
        if (not old and before.partial) or (
            (not old or not new) and before.ignores != after.ignores
        ):
            partial = True
            continue
        if not new:
            try:
                path = after.root / name
                if path.parent.resolve() != path.parent:
                    partial = True
                    continue
                path.lstat()
            except FileNotFoundError:
                pass
            except OSError:
                partial = True
                continue
            else:
                partial = True
                continue
        if len(files) >= 80 or budget <= 0 or time.monotonic() > deadline:
            partial = True
            break
        item = _diff(name, old, new)
        budget -= len(json.dumps(item, ensure_ascii=False).encode())
        if budget < 0:
            item.pop("diff", None)
            item["reason"] = "超出本轮预览限制"
            partial = True
        files.append(item)
    return {"files": files, "partial": partial, "time": time.time()}


def _history(session_id: str, scope: str) -> list[dict[str, Any]]:
    folder = meta_path(session_id).parent
    try:
        raw = _read(folder, folder / "changes.json", _LOG_LIMIT)
        saved = json.loads(raw)
        if saved["scope"] == scope and isinstance(saved["turns"], list):
            return saved["turns"]
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return []


def _finish(session_id: str, before: Snapshot, entry_id: str) -> None:
    turn = _compare(before, _scan(before.root))
    turn["entry_id"] = entry_id
    turns = [turn, *_history(session_id, before.scope)[:7]]
    payload = {"scope": before.scope, "turns": turns}
    while (
        len(turns) > 1
        and len(json.dumps(payload, ensure_ascii=False, indent=2).encode()) > _LOG_LIMIT
    ):
        turns.pop()
    if meta_path(session_id).is_file():
        write_json_sync(meta_path(session_id).with_name("changes.json"), payload)


async def begin_changes(workspace: str | None, access: str) -> Snapshot | None:
    if access not in {"workspace", "full"}:
        return None
    try:
        return await asyncio.to_thread(lambda: _scan(tool_workspace(workspace)))
    except Exception as exc:
        logger.warning(f"Workspace snapshot unavailable: {type(exc).__name__}")
        return None


async def finish_changes(session_id: str, before: Snapshot | None, entry_id: str) -> None:
    if before and _ID.fullmatch(session_id):
        try:
            await asyncio.to_thread(_finish, session_id, before, entry_id)
        except Exception as exc:
            logger.warning(f"Workspace diff unavailable: {type(exc).__name__}")


async def read_changes(session_id: str) -> dict[str, Any]:
    if not _ID.fullmatch(session_id):
        raise ValueError("无效会话")
    meta = await get_meta(session_id)
    if not meta or meta.id != session_id:
        raise ValueError("会话不存在")
    workspace = meta.workspace or (await load_settings()).active_workspace
    root = tool_workspace(workspace)
    return {"turns": await asyncio.to_thread(_history, session_id, _scope(root, _identity(root)))}
