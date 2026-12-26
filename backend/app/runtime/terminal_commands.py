"""Explicit, one-shot approvals for commands typed in the local terminal dock."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from ipaddress import ip_address
from pathlib import Path
from secrets import token_urlsafe
from time import monotonic

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from app.capabilities.permissions import AccessMode, command_allowed_for_mode
from app.core.settings import load_settings
from app.plugins import load_config
from app.plugins.shell import ShellConfig, UnixConfig
from app.tools.shell import SHELLS, ShellKind, ShellSession, ShellUnavailable

Scope = Callable[[str, AccessMode], Awaitable[tuple[Path, list[ShellKind]]]]


def _local(request: Request) -> None:
    # Require both a loopback peer and a loopback Host (including a port match
    # in Origin). CORS alone would still accept simple cross-site requests.
    try:
        local = request.client and ip_address(request.client.host).is_loopback
    except ValueError:
        local = False
    if (
        not local
        or request.url.hostname not in {"localhost", "127.0.0.1", "::1"}
        or request.headers.get("origin") != f"{request.url.scheme}://{request.url.netloc}"
        or request.headers.get("sec-fetch-site", "same-origin") != "same-origin"
    ):
        raise HTTPException(403, "手动命令仅限本机同源页面使用")


class Preview(BaseModel):
    access: AccessMode
    command: str = Field(min_length=1, max_length=8192)


class Approval(BaseModel):
    access: AccessMode
    token: str = Field(max_length=128)


@dataclass(frozen=True)
class Pending:
    session_id: str
    terminal_id: str
    access: AccessMode
    command: str
    cwd: str
    last_run: float | None
    expires: float


def terminal_commands(scope: Scope) -> APIRouter:
    router = APIRouter(prefix="/sessions/{session_id}/shells/{terminal_id}")
    pending: dict[str, Pending] = {}

    async def resolve(sid: str, tid: str, access: AccessMode, command: str) -> ShellSession:
        root, allowed = await scope(sid, access)
        terminal = SHELLS.by_id(tid, sid)
        if (
            not terminal
            or terminal.workspace != root
            or terminal.access_mode != access
            or terminal.kind not in allowed
            or command_allowed_for_mode(command, access)
        ):
            raise HTTPException(403, "当前会话、权限或 Agent 不允许在此终端执行命令")
        if terminal.running:
            raise HTTPException(409, "终端正在执行命令，请稍后重试")
        return terminal

    @router.post("/preview")
    async def preview(request: Request, session_id: str, terminal_id: str, payload: Preview):
        _local(request)
        if not payload.command.strip() or "\x00" in payload.command:
            raise HTTPException(400, "无效的终端命令")
        terminal = await resolve(session_id, terminal_id, payload.access, payload.command)
        now = monotonic()
        for key, item in list(pending.items()):
            if item.expires <= now or item.terminal_id == terminal_id:
                del pending[key]
        if len(pending) >= 128:
            raise HTTPException(429, "待确认命令过多")
        token = token_urlsafe(32)
        cwd = terminal.display_cwd()
        pending[token] = Pending(
            session_id,
            terminal_id,
            payload.access,
            payload.command,
            cwd,
            terminal.runs[-1]["at"] if terminal.runs else None,
            now + 60,
        )
        # Drop unconfirmed commands even if no more requests arrive.
        asyncio.get_running_loop().call_later(60, pending.pop, token, None)
        return {"token": token, "cwd": cwd}

    @router.post("/execute")
    async def execute(request: Request, session_id: str, terminal_id: str, payload: Approval):
        _local(request)
        item = pending.pop(payload.token, None)
        if (
            not item
            or item.session_id != session_id
            or item.terminal_id != terminal_id
            or item.access != payload.access
            or item.expires <= monotonic()
        ):
            raise HTTPException(409, "命令确认已失效，请重新提交")
        terminal = SHELLS.by_id(terminal_id, session_id)
        if not terminal:
            raise HTTPException(404, "终端已关闭")
        config = await load_config(
            f"shell-{terminal.kind}", UnixConfig if terminal.kind == "unix" else ShellConfig
        )
        assert isinstance(config, ShellConfig)
        settings = await load_settings()
        timeout = min(
            (
                v
                for v in (config.default_timeout, config.max_timeout, settings.tool_timeout)
                if v > 0
            ),
            default=0,
        )
        terminal = await resolve(session_id, terminal_id, payload.access, item.command)
        if item.cwd != terminal.display_cwd() or item.last_run != (
            terminal.runs[-1]["at"] if terminal.runs else None
        ):
            raise HTTPException(409, "终端状态已改变，请重新确认命令")
        try:
            await terminal.run(item.command, timeout=timeout, source="user")
        except ShellUnavailable as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True}

    return router
