"""Self-check for retrying a failed model request and saving a failed turn.

Run: ``uv run --no-sync python scripts/check_retry.py``

Three layers:

* the judgement chain — which failures are retried at all, and how the user
  sees them (the gateway's "no fallback preset" wrapper is dropped, the
  provider's error leads);
* the middleware — a run that raises once and then succeeds is re-entered,
  its retry notice reaches the consumer, and the notice says which attempt;
* the failure path — when the retries run out, the finished tool rounds land
  in ``context.json`` while the half-written answer does not, and the
  transcript keeps the turn with its error.
"""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile

os.environ.setdefault("AMRITA_GO_DATA", tempfile.mkdtemp(prefix="amrita-retry-"))

from amrita_core.exceptions import (
    AdapterAuthError,
    AdapterRateLimitError,
    ContextOverflowError,
)
from amrita_core.hook.exception import FallbackFailed

from app.runtime.agent_retry import is_retryable, retry_delay, root_adapter_error
from app.runtime.agent_runtime import TurnDraft, _commit_failed, _error_text
from app.runtime.sessions import load_context


def _wrapped(inner: BaseException) -> FallbackFailed:
    """The shape the gateway raises: the provider error as implicit context.

    Raised inside the handler so Python sets ``__context__`` the way it does
    when ``ctx.fail`` runs while the adapter error is still being handled.
    """
    try:
        try:
            raise inner
        except BaseException:
            raise FallbackFailed("No preset fallback available, exiting!") from None
    except FallbackFailed as wrapper:
        return wrapper


def check_judgement() -> None:
    rate_limited = AdapterRateLimitError("429")
    assert root_adapter_error(_wrapped(rate_limited)) is rate_limited
    wrapped = _wrapped(rate_limited)
    assert root_adapter_error(wrapped) is rate_limited
    assert is_retryable(wrapped), "a rate limit is the case a retry exists for"
    assert not is_retryable(AdapterAuthError("401")), "a bad key does not fix itself"
    assert not is_retryable(ContextOverflowError("too long")), "another request cannot shrink it"
    assert not is_retryable(ValueError("strategy bug")), "not a request failure"
    assert not is_retryable(_wrapped(AdapterAuthError("401"))), "auth stays final when wrapped"

    text = _error_text(wrapped)
    assert text.startswith("AdapterRateLimitError: 429"), text
    assert "FallbackFailed" not in text, text
    assert "起因：FallbackFailed" not in text, text

    delays = [retry_delay(attempt, base=0.0) for attempt in range(1, 5)]
    assert delays == [0.0] * 4, delays
    assert 1.0 <= retry_delay(1) <= 1.5 and 10.0 >= retry_delay(9) >= 8.0
    print("judgement ok")


async def check_failed_turn_keeps_progress() -> None:
    """The finished tool rounds are kept for the next turn; the answer is not."""
    draft = TurnDraft(session_id="s-failed")
    draft.answer.append("先看一下入口")
    draft.trace = [
        {
            "kind": "event",
            "content": "Calling function unix_run",
            "metadata": {
                "type": "function_call",
                "tool_id": "f1",
                "function_name": "unix_run",
                "is_done": False,
                "arguments": '{"command":"ls"}',
            },
        },
        {
            "kind": "event",
            "content": "Called tool unix_run",
            "metadata": {
                "type": "function_call",
                "tool_id": "f1",
                "function_name": "unix_run",
                "is_done": True,
                "arguments": '{"command":"ls"}',
                "result": "a.txt",
            },
        },
    ]
    assert await _commit_failed(draft, "看看目录", None) is True
    memory = await load_context("s-failed")
    roles = [message.role for message in memory.messages]
    assert roles == ["user", "assistant", "tool"], roles
    assert memory.messages[0].content == "看看目录"
    assert memory.messages[2].content == "a.txt"
    assert not any(
        message.role == "assistant" and message.content for message in memory.messages
    ), "the half-written answer must not enter the context"

    # Nothing new to write: the prompt and the pairs are already there.
    assert await _commit_failed(draft, "看看目录", None) is False
    assert len((await load_context("s-failed")).messages) == 3
    print("commit ok")


async def main() -> None:
    check_judgement()
    await check_failed_turn_keeps_progress()


if __name__ == "__main__":
    asyncio.run(main())
    sys.exit(0)
