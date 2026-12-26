"""Bridge Core turn interaction to AmritaGO's session-level FIFO.

Core's single pending input is consumed inside the active turn. Here each
queued prompt starts a new turn with its own model, permissions and history.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Protocol, runtime_checkable

from amrita_core.interaction import (
    DEFAULT_GRACEFUL_TIMEOUT,
    InteractionSpec,
    RevokeStatus,
    StopMode,
    StopResult,
)

from app.runtime.audit import BROKER
from app.runtime.limit_gate import LIMITS
from app.runtime.stream_hub import StreamChannel
from app.runtime.subagents import MANAGER as SUBAGENTS
from app.runtime.tool_gate import TOOLS


@dataclass(frozen=True)
class InjectSpec:
    """Which suspend points a workflow offers, and for which stop modes.

    `points` maps a node tag to the modes that may use it. The default (no
    points) means "this workflow cannot be stopped gracefully" — which is the
    honest answer for a single-round pipeline such as `chat`.
    """

    points: Mapping[str, frozenset[StopMode]] = MappingProxyType({})
    # Shown in the UI: "当前步骤结束后" beats a bare tag name.
    boundary: str = ""

    @property
    def graceful_tags(self) -> tuple[str, ...]:
        return tuple(tag for tag, modes in self.points.items() if StopMode.GRACEFUL in modes)

    @property
    def graceful(self) -> bool:
        return bool(self.graceful_tags)

    def core_spec(self) -> InteractionSpec:
        return InteractionSpec(points=self.graceful_tags, boundary=self.boundary)

    def to_public(self) -> dict[str, Any]:
        return {
            "immediate": True,
            "graceful": self.graceful,
            "points": list(self.graceful_tags),
            "boundary": self.boundary,
        }


@dataclass(frozen=True)
class QueuedPrompt:
    """A message waiting to become the next turn."""

    content: str
    attachments: tuple[dict[str, Any], ...] = ()
    source: str = "user"
    model: str | None = None
    access: str | None = None


@dataclass(frozen=True)
class PromptHandle:
    """Identity of one queued prompt, returned so it can be revoked."""

    id: str
    session_id: str
    content: str
    attachments: tuple[dict[str, Any], ...]
    created_at: float
    model: str | None = None
    access: str | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "content": self.content,
            "attachments": list(self.attachments),
            "created_at": self.created_at,
            "model": self.model,
            "access": self.access,
        }


@dataclass(frozen=True)
class OfferResult:
    handle: PromptHandle
    # Kept for old clients. Enqueuing no longer displaces another message.
    replaced: PromptHandle | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "handle": self.handle.to_public(),
            "replaced": self.replaced.to_public() if self.replaced else None,
        }


class PromptSlot:
    """One session's FIFO. Mutations never yield inside the critical section."""

    def __init__(self) -> None:
        self._queue: deque[PromptHandle] = deque()
        # Keep ids only, not the attachments from completed turns.
        self._taken: deque[str] = deque(maxlen=128)
        self.revision = 0
        self.editing = False
        self._lock = asyncio.Lock()

    def snapshot(self) -> dict[str, Any]:
        return {"revision": self.revision, "queue": [h.to_public() for h in self._queue]}

    async def offer(
        self, session_id: str, prompt: QueuedPrompt, *, priority: bool = False
    ) -> OfferResult:
        handle = PromptHandle(
            id=uuid.uuid4().hex,
            session_id=session_id,
            content=prompt.content,
            attachments=prompt.attachments,
            created_at=time.time(),
            model=prompt.model,
            access=prompt.access,
        )
        async with self._lock:
            if priority:
                self._queue.appendleft(handle)
            else:
                self._queue.append(handle)
            self.revision += 1
        return OfferResult(handle=handle)

    async def promote(self, handle_id: str) -> bool:
        async with self._lock:
            for handle in self._queue:
                if handle.id == handle_id:
                    self._queue.remove(handle)
                    self._queue.appendleft(handle)
                    self.revision += 1
                    return True
            return False

    async def take(self) -> PromptHandle | None:
        """Atomically remove and return the pending prompt.

        This is the linearization point: whoever wins this lock decides whether
        a concurrent `revoke` succeeds, so a revoked prompt can never start a
        turn and a started turn can never be revoked.
        """
        async with self._lock:
            if not self._queue:
                return None
            handle = self._queue.popleft()
            self._taken.append(handle.id)
            self.revision += 1
            return handle

    async def revoke(self, handle_id: str) -> RevokeStatus:
        async with self._lock:
            for handle in self._queue:
                if handle.id == handle_id:
                    self._queue.remove(handle)
                    self.revision += 1
                    return RevokeStatus.REVOKED
            if handle_id in self._taken:
                return RevokeStatus.TOO_LATE
        return RevokeStatus.NOT_FOUND

    async def peek(self) -> PromptHandle | None:
        async with self._lock:
            return self._queue[0] if self._queue else None

    async def clear(self) -> PromptHandle | None:
        async with self._lock:
            if not self._queue:
                return None
            handle = self._queue[0]
            self._queue.clear()
            self.revision += 1
            return handle


class PromptSlots:
    """Per-session slots.

    Keyed by session rather than kept as one global slot: a slot is the next
    message *of a conversation*, so two conversations must never see each
    other's queue.
    """

    def __init__(self) -> None:
        self._by_session: dict[str, PromptSlot] = {}

    def slot(self, session_id: str) -> PromptSlot:
        return self._by_session.setdefault(session_id, PromptSlot())

    def forget(self, session_id: str) -> None:
        self._by_session.pop(session_id, None)


SLOTS = PromptSlots()


@runtime_checkable
class PromptInjectAPI(Protocol):
    """What the socket layer needs in order to interrupt a running turn."""

    def capabilities(self) -> InjectSpec: ...

    async def stop(self, mode: StopMode) -> StopResult: ...

    async def offer(self, prompt: QueuedPrompt) -> OfferResult: ...

    async def revoke(self, handle_id: str) -> RevokeStatus: ...

    async def pending(self) -> PromptHandle | None: ...

    async def stop_and_offer(self, prompt: QueuedPrompt, mode: StopMode) -> StopResult: ...


class TurnInjector:
    """`PromptInjectAPI` bound to one live channel.

    The channel, not the session, owns the stream: each turn builds a fresh
    `ChatObject` and therefore a fresh `SuspendObjectStream`, so a suspend
    signal can only ever reach the turn it was armed on.
    """

    def __init__(self, channel: StreamChannel) -> None:
        self._channel = channel
        self._session_id = channel.session_id

    def capabilities(self) -> InjectSpec:
        return self._channel.inject or InjectSpec()

    async def offer(self, prompt: QueuedPrompt) -> OfferResult:
        return await SLOTS.slot(self._session_id).offer(self._session_id, prompt)

    async def revoke(self, handle_id: str) -> RevokeStatus:
        return await SLOTS.slot(self._session_id).revoke(handle_id)

    async def pending(self) -> PromptHandle | None:
        return await SLOTS.slot(self._session_id).peek()

    async def stop_and_offer(self, prompt: QueuedPrompt, mode: StopMode) -> StopResult:
        """Queue the message first, then stop.

        The order matters: a stop that succeeded while the offer failed would
        end the turn and hand the user nothing, with no handle to revoke.
        """
        await SLOTS.slot(self._session_id).offer(self._session_id, prompt, priority=True)
        return await self.stop(mode)

    async def stop(self, mode: StopMode) -> StopResult:
        channel = self._channel
        if channel.turn_finished:
            return StopResult(False, mode, reason="no_active_run")
        inbox = channel.interaction
        if inbox is None or inbox.finished:
            # Before ChatObject.begin(), slash commands and post-model work
            # belong to the application, not the Core interpreter.
            if channel.stop_requested:
                return StopResult(False, mode, reason="already_stopping")
            channel.early_stop = True
            result = StopResult(True, StopMode.IMMEDIATE, reason="no_active_interpreter")
        else:
            result = await inbox.request_stop(mode)
        if (
            result.accepted
            and not channel.turn_finished
            and result.reason not in {"turn_finished", "superseded"}
        ):
            if result.mode is StopMode.IMMEDIATE:
                # Core stops the producer. Release the GUI consumer too, even
                # if the producer was cancelled before it could publish EOF.
                channel.cancel_turn()
                BROKER.reject_session(self._session_id, "用户中止了本轮，确认请求已取消。")
                LIMITS.reject_session(self._session_id)
                TOOLS.cancel_session(self._session_id, "用户中止了本轮")
            await SUBAGENTS.cancel_running(self._session_id)
        return result


__all__ = [
    "DEFAULT_GRACEFUL_TIMEOUT",
    "SLOTS",
    "InjectSpec",
    "OfferResult",
    "PromptHandle",
    "PromptInjectAPI",
    "PromptSlot",
    "PromptSlots",
    "QueuedPrompt",
    "RevokeStatus",
    "StopMode",
    "StopResult",
    "TurnInjector",
]
