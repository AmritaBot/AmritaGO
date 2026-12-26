"""Park a run that spent its tool budget, and ask whether to keep going.

Transport only: publish an event and wait for a frame on the chat socket; the
policy belongs to the strategy that spent the budget. Answers are `continue`
(append rounds to this turn), `graceful` (wind down and answer) and `abort`
(drop the turn). A timeout, a stop or a missing channel resolve to
`graceful`.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

from amrita_sense.logging import logger

# Browser answers: `continue` appends rounds, `graceful` winds down, `abort` stops it.
Action = Literal["continue", "graceful", "abort"]

# Every action the browser may send; anything else is treated as `graceful`.
ACTIONS: tuple[str, ...] = ("continue", "graceful", "abort")

# Long enough to decide, short enough not to hold a turn open.
DEFAULT_TIMEOUT = 300.0


@dataclass
class _Pending:
    future: asyncio.Future[str] = field(
        default_factory=lambda: asyncio.get_event_loop().create_future()
    )
    budget: int = 0
    extension: int = 0
    created_at: float = field(default_factory=time.time)
    # Which conversation parked; a stop in one session must not answer another.
    session_id: str = ""


class LimitGate:
    """Pending "continue iterating?" requests, keyed by request id."""

    def __init__(self) -> None:
        self._pending: dict[str, _Pending] = {}

    def pending(self) -> list[dict[str, Any]]:
        return [
            {
                "id": key,
                "budget": item.budget,
                "extension": item.extension,
                "created_at": item.created_at,
            }
            for key, item in self._pending.items()
        ]

    def parked(self, session_id: str) -> bool:
        return any(
            item.session_id == session_id and not item.future.done()
            for item in self._pending.values()
        )

    def is_pending(self, request_id: str) -> bool:
        """Whether an answer could still reach the parked run.

        A replayed `limit` whose gate is gone would pop a card whose only
        possible outcome is "已过期", so the drain asks this before forwarding
        one; the browser never has to show a question it cannot answer.
        """
        return request_id in self._pending

    async def ask(
        self,
        channel: Any,
        *,
        budget: int,
        extension: int = 0,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> str:
        """Publish the question and wait for one of :data:`ACTIONS`."""
        request_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        pending = _Pending(
            future=loop.create_future(),
            budget=budget,
            extension=extension,
            session_id=str(getattr(channel, "session_id", "") or ""),
        )
        self._pending[request_id] = pending
        try:
            await channel.publish(
                {
                    "type": "limit",
                    "request_id": request_id,
                    "budget": budget,
                    "extension": extension,
                    "timeout": timeout,
                }
            )
            try:
                return await asyncio.wait_for(pending.future, timeout)
            except asyncio.TimeoutError:
                # Nobody answered: wind down instead of losing the work.
                logger.info(f"Tool-budget gate {request_id} timed out; winding down")
                return "graceful"
        finally:
            self._pending.pop(request_id, None)

    def resolve(self, request_id: str, action: str) -> bool:
        """Answer a pending gate. Returns False when it is already gone."""
        pending = self._pending.get(request_id)
        if pending is None:
            logger.warning(f"Tool-budget gate {request_id} is no longer pending")
            return False
        if pending.future.done():
            return False
        # An unknown word is treated as a timeout: wind down.
        pending.future.set_result(action if action in ACTIONS else "graceful")
        return True

    def reject_all(self) -> int:
        """Stop everything outstanding — used when the user stops the turn."""
        count = 0
        for pending in list(self._pending.values()):
            if pending.future.done():
                continue
            pending.future.set_result("abort")
            count += 1
        return count

    def reject_session(self, session_id: str) -> int:
        """Answer only this conversation's parked budget questions."""
        count = 0
        for pending in list(self._pending.values()):
            if pending.session_id != session_id or pending.future.done():
                continue
            pending.future.set_result("abort")
            count += 1
        return count


LIMITS = LimitGate()

__all__ = ["ACTIONS", "DEFAULT_TIMEOUT", "LIMITS", "Action", "LimitGate"]
