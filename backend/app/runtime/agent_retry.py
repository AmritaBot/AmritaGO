"""Retry a failed model request from the crashed request, or fail the turn with its progress kept.

Retryable failures (``AdapterError`` at the root) are re-run through the
middleware with the working context restored from a pre-run snapshot, so tool
rounds that already ran are not run again. Anything else, or retries exhausted,
is re-raised to ``run_turn`` to be saved as a failed turn.
"""

from __future__ import annotations

import asyncio
import random
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from amrita_core.exceptions import (
    AdapterAuthError,
    AdapterError,
    ContextOverflowError,
    UnsupportedContentError,
)
from amrita_core.hook.exception import FallbackFailed
from amrita_sense.logging import logger

if TYPE_CHECKING:
    from amrita_core.chatmanager import ChatObject

__all__ = [
    "EXCEPTION_IGNORED",
    "NON_RETRYABLE",
    "is_retryable",
    "make_retry_middleware",
    "root_adapter_error",
]

# Core only re-raises what is listed here; anything else is swallowed into a
# rolled-back context and a second, tool-less completion.
EXCEPTION_IGNORED: tuple[type[BaseException], ...] = (
    FallbackFailed,
    AdapterError,
    ContextOverflowError,
)

# Trying again cannot change the outcome of these.
NON_RETRYABLE: tuple[type[BaseException], ...] = (AdapterAuthError, UnsupportedContentError)

_BACKOFF_BASE = 1.0
_BACKOFF_MAX = 10.0


def root_adapter_error(exc: BaseException | None) -> AdapterError | None:
    """The :class:`AdapterError` at the root of the cause chain, or ``None``.

    ``FallbackFailed`` is what the gateway raises; the provider's own error
    hangs off it as ``__context__``. A failure with no adapter error at its
    root (a strategy bug, a broken tool) is not a request failure and is not
    retried.
    """
    seen: set[int] = set()
    current = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, AdapterError):
            return current
        current = current.__cause__ or current.__context__
    return None


def is_retryable(exc: BaseException | None) -> bool:
    """Whether a second request can plausibly succeed where this one failed."""
    if isinstance(exc, (ContextOverflowError, *NON_RETRYABLE)):
        return False
    adapter_error = root_adapter_error(exc)
    return adapter_error is not None and not isinstance(adapter_error, NON_RETRYABLE)


def retry_delay(
    attempt: int, base: float = _BACKOFF_BASE, max_delay: float = _BACKOFF_MAX
) -> float:
    """Bounded exponential backoff with jitter, so a retry does not land on
    the same rate-limit window as the request that just failed."""
    if base <= 0:
        return 0.0
    exp = min(max_delay, base * (2 ** (attempt - 1)))
    jitter = random.uniform(0.0, min(0.5, exp * 0.25))
    return min(max_delay, exp + jitter)


def make_retry_middleware(
    max_retry: int,
    on_retry: Callable[[BaseException, int, float], Awaitable[None]] | None = None,
    *,
    backoff_base: float = _BACKOFF_BASE,
    backoff_max: float = _BACKOFF_MAX,
) -> Callable[["ChatObject"], Awaitable[None]]:
    """Build the ``ChatObject(middleware=...)`` hook that retries a run.

    Args:
        max_retry: Retries after the first failure; ``0`` fails on the first error.
        on_retry: Called before each retry with the error, the attempt number
            (1-based) and the delay, so the caller can tell the user.
        backoff_base: Exponential backoff base in seconds; ``0`` waits nothing.
        backoff_max: Upper bound of one wait in seconds.

    Returns:
        An async callable of ``(chat)`` that replaces the plain interpreter run.
    """

    async def _middleware(chat: "ChatObject") -> None:
        attempt = 0
        while True:
            try:
                await chat._interpreter.run()
                return
            except Exception as exc:
                if attempt >= max_retry or not is_retryable(exc):
                    raise
                attempt += 1
                # Snapshot taken before the loop could roll the context back.
                snapshot = chat._di_working.context_wrap
                if on_retry is not None:
                    await on_retry(exc, attempt, retry_delay(attempt, backoff_base, backoff_max))
                if snapshot is not None:
                    chat._di_working.context_wrap = snapshot.copy()
                delay = retry_delay(attempt, backoff_base, backoff_max)
                logger.warning(
                    f"Model request failed ({type(exc).__name__}: {exc}); "
                    f"retrying from the crashed request in {delay:.2f}s, "
                    f"attempt {attempt}/{max_retry}"
                )
                if delay > 0:
                    await asyncio.sleep(delay)

    return _middleware
