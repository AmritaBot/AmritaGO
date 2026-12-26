"""Replayable per-stream event buffer.

The agent appends events to a :class:`StreamChannel` and a WebSocket handler
drains it: writing never raises, so a disconnected browser cannot break a run,
and a reconnect replays the run from the start. Storage is an append-only
`StringIO` holding one JSON event per line.
"""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from io import StringIO
from typing import TYPE_CHECKING, Any

from amrita_core.interaction import InteractionInbox, StopMode

# Deferred `InjectSpec` import avoids a cycle with `prompt_inject`.
if TYPE_CHECKING:
    from app.runtime.prompt_inject import InjectSpec


class StreamChannel:
    """Append-only event log for one agent run."""

    def __init__(self, session_id: str, stream_id: str | None = None) -> None:
        self.session_id = session_id
        self.stream_id = stream_id or uuid.uuid4().hex
        self.created_at = time.time()
        self.done = False
        self.cancelled = False
        self.error: str | None = None
        # Cut off at the gate: nothing follows, no summary and no last model call.
        self.aborted = False
        self.early_stop = False
        self._buf = StringIO()
        self._lock = asyncio.Lock()
        self._version = 0
        self._changed = asyncio.Event()
        # Set by whoever started the run, so the socket can cancel it.
        self.task: asyncio.Task[None] | None = None
        # Active turn to cancel while leaving queued prompts for their own turn.
        self.turn_task: asyncio.Task[None] | None = None
        # An early stop is latched until run_turn has persisted the user prompt.
        self.interruptible = False
        self.mcp_skip: asyncio.Event | None = None
        self.interaction: InteractionInbox | None = None
        # `InjectSpec` of the workflow this turn runs.
        self.inject: InjectSpec | None = None
        # Summary of the last finished turn, republished as `done` by the driver.
        self.turn_summary: dict[str, Any] | None = None
        # Next channel in the chain; the forwarder follows it when this one ends.
        self.successor: StreamChannel | None = None

    @property
    def stop_requested(self) -> bool:
        return self.early_stop or bool(self.interaction and self.interaction.stop_requested)

    @property
    def stop_mode(self) -> StopMode | None:
        if self.early_stop:
            return StopMode.IMMEDIATE
        return self.interaction.stop_mode if self.interaction else None

    @property
    def finished(self) -> bool:
        """Whether this channel can no longer accept a stop."""
        return self.done or self.cancelled or self.successor is not None

    @property
    def turn_finished(self) -> bool:
        return (
            self.finished
            or self.turn_summary is not None
            or (self.turn_task is not None and self.turn_task.done())
        )

    def cancel(self) -> None:
        """Ask the run to stop. Safe to call repeatedly or after completion."""
        self.cancelled = True
        if self.task is not None and not self.task.done():
            self.task.cancel()

    def cancel_turn(self) -> None:
        """Stop the turn that is running right now, keeping the chain alive.

        Never cancel the chain: a late stop on a previous turn must not kill a
        successor, and a stop during setup is observed via stop_requested.
        """
        turn = self.turn_task
        if self.interruptible and turn is not None and not turn.done():
            turn.cancel()

    def notify(self) -> None:
        """Wake a forwarder without appending an event.

        Used when a successor channel is linked in: the reader parked on this
        channel has nothing new to send, but it does need to look again.
        """
        self._version += 1
        self._changed.set()

    async def publish(self, event: dict[str, Any]) -> None:
        """Append one event. Never raises, never blocks on a consumer."""
        payload = dict(event)
        payload.setdefault("stream_id", self.stream_id)
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        async with self._lock:
            self._buf.write(line)
            if payload.get("type") == "done":
                self.done = True
            elif payload.get("type") == "error":
                self.error = str(payload.get("message", ""))
            self._version += 1
            self._changed.set()

    @property
    def size(self) -> int:
        return len(self._buf.getvalue())

    def read_from(self, offset: int) -> tuple[list[str], int, bool]:
        """Return `(lines, new_offset, done)` starting at `offset`."""
        text = self._buf.getvalue()
        if offset >= len(text):
            return [], len(text), self.done
        tail = text[offset:]
        lines = [line for line in tail.split("\n") if line]
        return lines, len(text), self.done

    async def wait_change(self, since_version: int, timeout: float = 30.0) -> bool:
        """Block until new data arrives; `False` on timeout."""
        while True:
            if self._version != since_version:
                return True
            self._changed.clear()
            if self._version != since_version:
                return True
            try:
                await asyncio.wait_for(self._changed.wait(), timeout)
            except asyncio.TimeoutError:
                return False

    @property
    def version(self) -> int:
        return self._version


class StreamHub:
    """Registry of the newest channel per session."""

    def __init__(self) -> None:
        self._by_stream: dict[str, StreamChannel] = {}
        self._latest: dict[str, str] = {}
        self._lock = asyncio.Lock()

    async def create(self, session_id: str) -> StreamChannel:
        channel = StreamChannel(session_id)
        async with self._lock:
            # Drop the previous channel: its content is already in history.jsonl.
            previous = self._latest.get(session_id)
            if previous:
                self._by_stream.pop(previous, None)
            self._by_stream[channel.stream_id] = channel
            self._latest[session_id] = channel.stream_id
        return channel

    def get(self, stream_id: str) -> StreamChannel | None:
        return self._by_stream.get(stream_id)

    def latest(self, session_id: str) -> StreamChannel | None:
        stream_id = self._latest.get(session_id)
        return self._by_stream.get(stream_id) if stream_id else None

    def busy(self, session_id: str) -> bool:
        """Whether a turn is still running for this session.

        Used to keep file-level edits (compaction) out of a live run: the run
        holds its own context copy and would write it back on its way out.
        """
        channel = self.latest(session_id)
        if channel is None or channel.done or channel.cancelled:
            return False
        return channel.task is not None and not channel.task.done()

    async def forget(self, session_id: str) -> None:
        async with self._lock:
            stream_id = self._latest.pop(session_id, None)
            if stream_id:
                self._by_stream.pop(stream_id, None)


HUB = StreamHub()


class Notifiers:
    """Sockets currently viewing a session, for frames sent outside any run.

    A stream closes with `done`, so anything that lands later (a title the
    model wrote after the answer) cannot go through the channel. Senders are
    plain async callables so this module stays free of the WebSocket type.
    """

    def __init__(self) -> None:
        self._by_session: dict[str, set[Any]] = {}

    def bind(self, session_id: str, send: Any) -> None:
        self._by_session.setdefault(session_id, set()).add(send)

    def unbind(self, session_id: str, send: Any) -> None:
        senders = self._by_session.get(session_id)
        if not senders:
            return
        senders.discard(send)
        if not senders:
            self._by_session.pop(session_id, None)

    async def notify(self, session_id: str, frame: str) -> None:
        for send in list(self._by_session.get(session_id, ())):
            try:
                await send(frame)
            except Exception:
                self.unbind(session_id, send)


NOTIFY = Notifiers()
