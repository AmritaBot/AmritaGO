"""Workspace registry.

A workspace is a directory the user can point the agent at. The list lives in
`workspaces.json` so the switcher only offers directories the user chose and
the backend can validate any client-supplied path.
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path

from pydantic import BaseModel

from app.core.config import PATHS, PROJECT_ROOT


class Workspace(BaseModel):
    name: str
    path: str
    added_at: float
    # Wall clock of the last turn, session or default switch in this directory.
    last_used: float = 0


def _forbidden(path: Path) -> bool:
    """A filesystem root or the user's home: too broad to hand an agent."""
    return path.parent == path or path == Path.home()


def resolve_workspace(raw: str | None) -> Path:
    """The directory tools work in: the configured one, else the project root.

    Deliberately not `Path.cwd()`: the server usually starts inside
    `backend/`, so cwd would silently become "the workspace".
    """
    if raw:
        candidate = Path(raw).expanduser()
        if candidate.is_dir():
            return candidate.resolve()
    return PROJECT_ROOT


def tool_workspace(raw: str | None) -> Path:
    """Never redirect an unavailable workspace to the server checkout."""
    root = Path(raw).expanduser().resolve() if raw else PROJECT_ROOT
    if not root.is_dir() or _forbidden(root):
        raise ValueError("工作区不存在或范围过大，请重新选择")
    return root


def _entry(path: Path) -> Workspace:
    return Workspace(name=path.name or str(path), path=str(path), added_at=time.time())


def _load_sync() -> list[Workspace]:
    import json

    data = PATHS.workspaces_file
    raw = json.loads(data.read_text(encoding="utf-8") or "[]") if data.exists() else []
    out: list[Workspace] = []
    for item in raw:
        try:
            entry = Workspace.model_validate(item)
        except ValueError:
            continue
        if not _forbidden(Path(entry.path)):
            out.append(entry)
    if not any(w.path == str(PROJECT_ROOT) for w in out):
        out.insert(0, _entry(PROJECT_ROOT))
    return out


def _save_sync(items: list[Workspace]) -> None:
    import json

    PATHS.workspaces_file.parent.mkdir(parents=True, exist_ok=True)
    PATHS.workspaces_file.write_text(
        json.dumps([w.model_dump() for w in items], ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


async def list_workspaces() -> list[dict]:
    items = await asyncio.to_thread(_load_sync)
    # Most recently used first; ties keep registry order, never-touched ones sink.
    items.sort(key=lambda w: w.last_used, reverse=True)
    return [w.model_dump() for w in items]


async def touch_workspace(raw: str | None) -> None:
    """Stamp a workspace as used so the sidebar can order by recency.

    Best effort: a missing registry file or an unregistered path must not fail
    the turn that triggered it.
    """
    if not raw:
        return

    def _touch() -> None:
        resolved = str(Path(raw).expanduser().resolve())
        items = _load_sync()
        for item in items:
            if item.path == resolved:
                item.last_used = time.time()
                _save_sync(items)
                return

    try:
        await asyncio.to_thread(_touch)
    except (OSError, ValueError):
        return


async def add_workspace(raw: str) -> dict:
    candidate = await asyncio.to_thread(Path(raw).expanduser)
    try:
        resolved = candidate.resolve(strict=True)
    except OSError as exc:
        raise ValueError(f"目录不存在：{candidate}") from exc
    if not resolved.is_dir():
        raise ValueError("路径不是目录")
    if _forbidden(resolved):
        raise ValueError("不能把根目录或用户主目录作为工作区")

    def _work() -> dict:
        items = _load_sync()
        for item in items:
            if item.path == str(resolved):
                return item.model_dump()
        entry = _entry(resolved)
        items.append(entry)
        _save_sync(items)
        return entry.model_dump()

    return await asyncio.to_thread(_work)


async def remove_workspace(raw: str) -> bool:
    resolved = str((await asyncio.to_thread(Path(raw).expanduser)).resolve())
    if resolved == str(PROJECT_ROOT):
        raise ValueError("不能移除默认工作区")

    def _work() -> bool:
        items = _load_sync()
        remaining = [w for w in items if w.path != resolved]
        if len(remaining) == len(items):
            return False
        _save_sync(remaining)
        return True

    return await asyncio.to_thread(_work)
