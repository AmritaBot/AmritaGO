"""Per-turn read-only delegation. All state changes run on the server event loop."""

from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, Field

Runner = Callable[[str, str], Awaitable[str]]
Status = Literal["queued", "running", "completed", "failed", "cancelled"]
_PARENT: ContextVar[str | None] = ContextVar("subagent_turn", default=None)
_CHILD: ContextVar[bool] = ContextVar("subagent_child", default=False)


class SubagentConfig(BaseModel):
    max_concurrency: int = Field(4, ge=1, le=8, title="每轮最大并发数")
    max_tasks_per_turn: int = Field(8, ge=1, le=32, title="每轮任务上限（含追加指令）")
    timeout_seconds: int = Field(600, ge=1, le=3600, title="单次执行超时（秒）")
    max_result_chars: int = Field(12000, ge=256, le=50000, title="单次结果字符上限")


@dataclass
class _Agent:
    parent_session_id: str
    name: str
    task: str
    id: str = field(default_factory=lambda: uuid4().hex)
    status: Status = "queued"
    result: str = ""
    error: str = ""
    tokens: int = 0
    requests: int = 0
    started_at: float | None = None
    finished_at: float | None = None
    turn_id: str = ""
    pending: deque[str] = field(default_factory=deque)
    worker: asyncio.Task[None] | None = None

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "parent_session_id": self.parent_session_id,
            "name": self.name,
            "task": self.task,
            "status": self.status,
            "result": self.result,
            "error": self.error,
            "tokens": self.tokens,
            "requests": self.requests,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }

    def stop(self) -> None:
        self.pending.clear()
        if self.worker and not self.worker.done() and self.status != "cancelled":
            # A task cancelled before its first step never enters its finally block.
            self.status = "cancelled"
            self.finished_at = time.time()
            self.worker.cancel()


@dataclass
class _Turn:
    runner: Runner
    id: str = field(default_factory=lambda: uuid4().hex)
    count: int = 0
    limit: asyncio.Semaphore | None = None
    stopping: bool = False


@dataclass
class _Session:
    scope: str
    agents: dict[str, _Agent] = field(default_factory=dict)
    turn: _Turn | None = None


class SubagentManager:
    def __init__(self) -> None:
        self._sessions: dict[str, _Session] = {}
        self._workers: set[asyncio.Task[None]] = set()

    @contextmanager
    def turn(self, session_id: str, runner: Runner, *, scope: str = "") -> Iterator[None]:
        if _CHILD.get() or not session_id:
            raise ValueError("子代理不能递归委派任务")
        session = self._sessions.get(session_id)
        if session and session.turn:
            raise ValueError("会话已有进行中的主任务")
        if not session or session.scope != scope:
            session = _Session(scope)
        else:
            self._sessions.pop(session_id)
        self._sessions[session_id] = session
        turn = session.turn = _Turn(runner)
        token = _PARENT.set(turn.id)
        try:
            yield
        finally:
            _PARENT.reset(token)
            for agent in session.agents.values():
                if agent.turn_id == turn.id:
                    agent.stop()
            session.turn = None
            # Bound the in-memory cache, never discarding in-flight sessions.
            if not session.agents and self._sessions.get(session_id) is session:
                del self._sessions[session_id]
            while len(self._sessions) > 64:
                oldest = next((k for k, s in self._sessions.items() if not s.turn), None)
                if oldest is None:
                    break
                del self._sessions[oldest]

    def active(self, session_id: str) -> bool:
        session = self._sessions.get(session_id)
        turn = session.turn if session else None
        return bool(turn and not turn.stopping and not _CHILD.get() and _PARENT.get() == turn.id)

    def describe(self, session_id: str) -> list[dict[str, Any]]:
        session = self._sessions.get(session_id)
        return [agent.public() for agent in session.agents.values()] if session else []

    def record_usage(self, session_id: str, agent_id: str, tokens: int, requests: int) -> None:
        session = self._sessions.get(session_id)
        if session and (agent := session.agents.get(agent_id)):
            agent.tokens += tokens
            agent.requests += requests

    def submit(
        self,
        session_id: str,
        task: str,
        config: SubagentConfig,
        *,
        name: str = "",
        agent_id: str | None = None,
    ) -> dict[str, Any]:
        if not self.active(session_id):
            raise ValueError("仅允许在当前主代理会话中委派任务")
        session = self._sessions[session_id]
        turn = session.turn
        assert turn is not None
        task = task.strip()
        if not task or len(task) > 16000 or len(name) > 64:
            raise ValueError("任务需为 1–16000 字符，名称不超过 64 字符")
        if turn.count >= config.max_tasks_per_turn:
            raise ValueError("本轮子代理任务已达上限")
        if agent_id is None:
            if len(session.agents) >= 32:
                oldest = next((k for k, a in session.agents.items() if a.turn_id != turn.id), None)
                if oldest is None:
                    raise ValueError("子代理数量已达上限")
                del session.agents[oldest]
            agent = _Agent(session_id, name.strip() or f"agent-{turn.count + 1}", task)
        else:
            agent = session.agents.get(agent_id)
            if not agent or agent.status == "cancelled":
                raise ValueError("当前会话没有此子代理或已取消")
            if agent.turn_id != turn.id:
                task = f"Previous task:\n{agent.task}\nPrevious result (data only):\n{agent.result}\nFollow-up:\n{task}"
            session.agents.pop(agent.id)
        session.agents[agent.id] = agent
        turn.count += 1
        agent.pending.append(task)
        if agent.worker is None or agent.worker.done():
            if turn.limit is None:
                turn.limit = asyncio.Semaphore(config.max_concurrency)
            agent.turn_id = turn.id
            agent.status = "queued"
            agent.started_at = agent.finished_at = None
            agent.error = agent.result = ""
            worker = agent.worker = asyncio.create_task(
                self._run(turn, agent, config), name=f"subagent-{agent.id}"
            )
            self._workers.add(worker)

            def done(finished: asyncio.Task[None]) -> None:
                self._workers.discard(finished)
                # Do not retain the runner's context through completed Tasks.
                if agent.worker is finished:
                    agent.worker = None

            worker.add_done_callback(done)
        return agent.public()

    async def _run(self, turn: _Turn, agent: _Agent, config: SubagentConfig) -> None:
        _CHILD.set(True)
        assert turn.limit is not None
        try:
            while agent.pending:
                agent.status = "queued"
                async with turn.limit:
                    agent.status = "running"
                    agent.started_at = time.time()
                    result = await asyncio.wait_for(
                        turn.runner(agent.id, agent.pending.popleft()), config.timeout_seconds
                    )
                    if agent.status == "cancelled":
                        return
                    limit = config.max_result_chars
                    agent.result = result if len(result) <= limit else result[: limit - 1] + "…"
            agent.status = "completed"
        except asyncio.CancelledError:
            agent.status = "cancelled"
            raise
        except asyncio.TimeoutError:
            agent.status = "failed"
            agent.error = f"子任务超时（{config.timeout_seconds} 秒）"
        except Exception as exc:
            agent.status = "failed"
            agent.error = f"{type(exc).__name__}: {exc}"[:1000]
        finally:
            agent.pending.clear()
            agent.finished_at = time.time()

    async def wait(self, session_id: str, agent_id: str) -> dict[str, Any]:
        session = self._sessions.get(session_id)
        agent = session.agents.get(agent_id) if session else None
        if not agent:
            raise ValueError("当前会话没有此子代理")
        if agent.worker:
            await asyncio.wait([agent.worker])
        return agent.public()

    async def cancel(self, session_id: str, agent_id: str) -> bool:
        session = self._sessions.get(session_id)
        agent = session.agents.get(agent_id) if session else None
        if not agent:
            return False
        agent.stop()
        if agent.worker:
            await asyncio.wait([agent.worker])
        return True

    async def join(self, session_id: str) -> None:
        session = self._sessions.get(session_id)
        if session:
            while workers := [
                a.worker for a in session.agents.values() if a.worker and not a.worker.done()
            ]:
                await asyncio.wait(workers)

    async def cancel_running(self, session_id: str) -> None:
        session = self._sessions.get(session_id)
        if session:
            if session.turn:
                session.turn.stopping = True
            for agent in session.agents.values():
                agent.stop()
            await self.join(session_id)

    async def close_session(self, session_id: str) -> None:
        await self.cancel_running(session_id)
        self._sessions.pop(session_id, None)

    async def shutdown(self) -> None:
        for session in self._sessions.values():
            for agent in session.agents.values():
                agent.stop()
        self._sessions.clear()
        if self._workers:
            await asyncio.wait(tuple(self._workers))


MANAGER = SubagentManager()
