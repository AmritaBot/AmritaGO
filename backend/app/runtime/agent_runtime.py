"""Agent runtime: wires AmritaCore backends to the on-disk session store.

:func:`run_turn` never writes to a socket: it publishes events into a
:class:`~.stream_hub.StreamChannel` that the WebSocket handler drains, so a
dropped connection cannot fail a run and reconnecting replays the buffer.

Event `type` values: `start`, `delta`, `reasoning`, `meta`,
`error`, `done`.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncGenerator
from contextlib import suppress
from dataclasses import dataclass, field
from typing import Any

from amrita_core import ChatObject
from amrita_core.base.adapter import MessageContent
from amrita_core.base.backend import AbilityBackend, BackendSlots, MemoryBackend
from amrita_core.components.compaction import ContextCompactor, split_history
from amrita_core.config import AmritaConfig, get_config
from amrita_core.consts import DEFAULT_TEMPLATE
from amrita_core.contents import MessageMetadataPayloadSystem, MessageWithMetadata
from amrita_core.contexts import AbilityContext, DatabackendOptions
from amrita_core.hook.exception import FallbackFailed
from amrita_core.preset import MultiPresetManager
from amrita_core.tools.manager import MultiToolsManager
from amrita_core.tools.mcp import MultiClientManager
from amrita_core.types import Function, MemoryModel, Message, ModelPreset, ToolCall, ToolResult
from amrita_core.types.preset import ThinkingConfig, resolve_max_context
from amrita_core.usage import SessionUsageProxy
from amrita_sense.logging import logger

from app.agents import AgentPreset
from app.capabilities import CapabilityCatalog
from app.capabilities.permissions import LABELS as ACCESS_LABELS
from app.capabilities.skills import build_skill_usage_prompt
from app.core.config import DEFAULT_SYSTEM_PROMPT
from app.core.settings import AppSettings
from app.runtime import events, fallback_watch, session_memory
from app.runtime.agent_retry import EXCEPTION_IGNORED, make_retry_middleware, root_adapter_error
from app.runtime.attachments import build_user_content
from app.runtime.billing import SessionBillingBackend, TurnUsage, summarize
from app.runtime.commands import COMMANDS, CommandContext, CommandMatch
from app.runtime.session_title import apply_title, generate_title
from app.runtime.sessions import (
    HistoryEntry,
    append_history,
    bump_session,
    get_meta,
    load_context,
    record_turn_usage,
    save_context,
    save_meta,
    trace_event,
    trace_reasoning,
    trace_text,
)
from app.runtime.stream_hub import StreamChannel
from app.runtime.tool_limit import for_run
from app.runtime.workflows import DEFAULT_WORKFLOW, WORKFLOWS


class _RetryEventMetadata(MessageMetadataPayloadSystem, total=False):
    """A retry notice; `attempt` is what the UI shows next to it."""

    attempt: int


@dataclass
class TurnDraft:
    """What one turn has produced so far.

    Kept outside the generator on purpose. A cancelled turn closes the
    generator, and everything accumulated in its local variables would close
    with it — which is exactly the content a stopped turn must still keep.
    """

    session_id: str
    agent_name: str = ""
    workflow: str = ""
    trace: list[dict[str, Any]] = field(default_factory=list)
    answer: list[str] = field(default_factory=list)
    # Where each step's narration ends in `answer`; the rest is the answer.
    sections: list[dict[str, Any]] = field(default_factory=list)
    # Step that was running when the current section started.
    current_step: str = ""
    error: str | None = None
    steps: int = 0
    tool_calls: int = 0
    # A call is announced twice (start and finish), so count ids, not events.
    counted_tools: set[str] = field(default_factory=set)
    first_delta_at: float | None = None
    last_delta_at: float | None = None
    # History entry the client should rename its assistant bubble to.
    entry_id: str | None = None
    # The assistant entry is already in `history.jsonl`.
    history_written: bool = False
    # The turn's messages are already in `context.json`.
    context_written: bool = False
    # The run reached its normal end, `COMMIT_MEMORY` included.
    committed: bool = False
    # Ended by a user stop rather than by the model finishing.
    stopped: bool = False

    @property
    def answer_text(self) -> str:
        return "".join(self.answer)

    def close_section(self, next_step: str) -> None:
        """Mark where the running step's narration ends.

        A step-driven workflow makes the model talk at every step, and each of
        those talks is a summary of everything so far. Concatenated into one
        block they read as the answer repeating itself, so the boundaries are
        recorded here and the UI folds everything before the last boundary
        away. Only a boundary with text in front of it is worth storing.
        """
        end = len(self.answer_text)
        start = self.sections[-1]["end"] if self.sections else 0
        if end > start and self.answer_text[start:end].strip():
            self.sections.append({"step": self.current_step, "end": end})
        self.current_step = next_step

    def settle_sections(self) -> None:
        """The text after the last boundary is the answer.

        A workflow that announces a step *after* the closing sentence would
        leave an empty answer, so boundaries with nothing behind them are
        dropped: their text becomes the answer instead.
        """
        while self.sections:
            tail = self.answer_text[self.sections[-1]["end"] :]
            if tail.strip():
                return
            self.sections.pop()


def _text_of(content: Any) -> str:
    """Flatten a message content that may be a string or a list of parts."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            text = getattr(part, "text", None)
            if text is None and isinstance(part, dict):
                text = part.get("text")
            if text is not None:
                parts.append(str(text))
        return "".join(parts)
    return str(content)


async def _commit_interrupted(
    draft: TurnDraft,
    user_input: str,
    attachments: list[dict[str, Any]] | None,
) -> None:
    """Write a stopped turn into the context file.

    `COMMIT_MEMORY` never runs for a cancelled turn, so the next turn would
    start without the message that was just sent — and, worse, without the
    answer that was already streamed to the user. The transcript and the
    context have to agree, so both are written here.

    The check is on content, not on a flag: a turn can be cancelled *after* the
    workflow committed, and appending again would duplicate it.
    """
    if draft.context_written:
        return
    memory = await load_context(draft.session_id)
    messages = memory.messages
    answer = draft.answer_text
    last = messages[-1] if messages else None
    if last is not None and last.role == "assistant" and _text_of(last.content) == answer:
        return
    if last is not None and last.role == "user" and _text_of(last.content) == user_input:
        if answer:
            messages.append(Message(role="assistant", content=answer))
    else:
        messages.append(
            Message(role="user", content=build_user_content(user_input, attachments or []))
        )
        if answer:
            messages.append(Message(role="assistant", content=answer))
    # A cancelled turn loses the tool rounds it already paid for; replay them.
    messages.extend(_tool_exchanges(draft.trace))
    draft.context_written = True
    await save_context(draft.session_id, memory)


async def _commit_failed(
    draft: TurnDraft, user_input: str, attachments: list[dict[str, Any]] | None
) -> bool:
    """Keep what a failed turn already did, so the next one does not start over.

    `COMMIT_MEMORY` is skipped when the run raises, so without this the
    finished tool rounds vanish from the context and the next turn repeats the
    same probing (AmritaBot's `_commit_partial_progress` keeps its snapshot
    for the same reason). Only the prompt and the tool pairs are written: the
    half-finished answer the user saw is in the transcript, but as context it
    would read as something the model said.

    Returns whether anything was written; idempotent, so a second call
    neither duplicates the prompt nor the tool pairs.
    """
    if draft.context_written:
        return False
    try:
        memory = await load_context(draft.session_id)
    except Exception as exc:  # pragma: no cover - unreadable context
        logger.opt(exception=exc).error("Could not read the context to save a failed turn")
        return False
    messages = memory.messages
    exchanges = _tool_exchanges(draft.trace)
    # A pair is already stored when a result with that tool id is in the context.
    stored = {
        getattr(message, "tool_call_id", None)
        for message in messages
        if getattr(message, "role", None) == "tool"
    }
    fresh = [
        message
        for pair in _pairs(exchanges)
        if pair[1].tool_call_id not in stored
        for message in pair
    ]
    prompt = build_user_content(user_input, attachments or [])
    last = messages[-1] if messages else None
    has_prompt = last is not None and last.role == "user" and _text_of(last.content) == user_input
    if has_prompt:
        # The prompt was written before the run started; the pairs follow it.
        written = bool(fresh)
        if fresh:
            messages.extend(fresh)
    else:
        messages.append(Message(role="user", content=prompt))
        messages.extend(fresh)
        written = True
    if written:
        draft.context_written = True
        await save_context(draft.session_id, memory)
    return written


def _pairs(messages: list[Any]) -> list[tuple[Any, Any]]:
    """Group `assistant(tool_calls)` + `tool` messages rebuilt from a trace."""
    return [(messages[index], messages[index + 1]) for index in range(0, len(messages) - 1, 2)]


def _tool_exchanges(trace: list[dict[str, Any]]) -> list[Any]:
    """Rebuild the finished tool rounds of a cut-off turn.

    An immediate stop closes the generator before `COMMIT_MEMORY`, so every
    result the turn collected would be dropped and the next turn would start
    the same probing over again — the exact opposite of what the user asked for
    when they interrupted to *add* information. The transcript already holds
    them, so they are replayed in the shape `COMMIT_MEMORY` would have
    written: an `assistant` message carrying `tool_calls` followed by the
    matching `tool` result (providers reject an orphaned tool message).

    A call with no result never returned; inventing one would put words in the
    model's mouth, so it is skipped and the next turn knows nothing about it.
    """
    slots: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for entry in trace:
        metadata = entry.get("metadata") or {}
        if metadata.get("type") != "function_call":
            continue
        tool_id = str(metadata.get("tool_id") or "")
        if not tool_id:
            continue
        if tool_id not in slots:
            order.append(tool_id)
        slot = slots.setdefault(tool_id, {})
        name = metadata.get("function_name")
        if isinstance(name, str) and name:
            slot["name"] = name
        arguments = metadata.get("arguments")
        if isinstance(arguments, str) and arguments:
            slot["arguments"] = arguments
        result = metadata.get("result")
        # Text or a list of content blocks; both replay into a tool message.
        if isinstance(result, str) or isinstance(result, list):
            slot["result"] = result

    rebuilt: list[Any] = []
    for tool_id in order:
        slot = slots[tool_id]
        result = slot.get("result")
        if result is None:
            continue
        name = str(slot.get("name") or "tool")
        rebuilt.append(
            Message(
                role="assistant",
                content=None,
                tool_calls=[
                    ToolCall(
                        id=tool_id,
                        function=Function(name=name, arguments=str(slot.get("arguments") or "{}")),
                    )
                ],
            )
        )
        rebuilt.append(ToolResult(role="tool", name=name, content=result, tool_call_id=tool_id))
    return rebuilt


class SessionMemoryBackend(MemoryBackend):
    """Loads/commits the session's JSON context file."""

    def __init__(self, session_id: str) -> None:
        self._session_id = session_id

    async def load_memory(self, session_id: str) -> MemoryModel:
        del session_id
        memory = await load_context(self._session_id)
        return memory.model_copy(deep=True)

    async def commit_memory(self, session_id: str, memory: MemoryModel) -> None:
        del session_id
        await save_context(self._session_id, memory)


class SessionAbilityBackend(AbilityBackend):
    """Supplies tools, MCP clients and presets from one capability catalog."""

    def __init__(self, preset: ModelPreset, catalog: CapabilityCatalog) -> None:
        self._preset = preset
        self._catalog = catalog

    async def load_ability_all(self, session_id: str) -> AbilityContext:
        del session_id
        tools = self._catalog.build_tools()
        return AbilityContext(
            tools=tools,
            presets=self._build_presets(),
            mcp=self._catalog.build_mcp_view(tools),
        )

    async def load_mcp_clients(self, session_id: str) -> MultiClientManager:
        del session_id
        return self._catalog.build_mcp_view()

    async def load_tools(self, session_id: str) -> MultiToolsManager:
        del session_id
        return self._catalog.build_tools()

    async def load_presets(self, session_id: str) -> MultiPresetManager:
        del session_id
        return self._build_presets()

    def _build_presets(self) -> MultiPresetManager:
        presets = MultiPresetManager()
        presets.add_preset(self._preset)
        presets.set_default_preset(self._preset)
        return presets


def _system_prompt(
    settings: AppSettings,
    agent: AgentPreset | None = None,
    session_id: str | None = None,
) -> str:
    """The preset's own body, plus the sections the runtime owns.

    The system prompt belongs to the agent preset — a mode is defined by its
    instructions. There is no global prompt to merge in: the only things added
    here are capabilities the user enabled globally (skills) and the session
    scratch directory the run actually created.
    """
    base = agent.prompt.strip() if agent and agent.prompt.strip() else DEFAULT_SYSTEM_PROMPT
    sections = [base.rstrip()]
    if agent is not None and agent.memory == "session" and session_id:
        sections.append(session_memory.describe(session_id))
    skill_section = build_skill_usage_prompt(settings.enabled_skills)
    if skill_section:
        sections.append(skill_section)
    return "\n\n".join(sections) + "\n"


def _serialize_meta(item: MessageWithMetadata) -> dict[str, Any]:
    metadata: dict[str, Any] = {}
    for key, value in dict(item.metadata).items():
        if isinstance(value, BaseException):
            metadata[key] = f"{type(value).__name__}: {value}"
        elif isinstance(value, (str, int, float, bool)) or value is None:
            metadata[key] = value
        else:
            metadata[key] = str(value)
    return {"content": item.content, "metadata": metadata}


def _is_reasoning(metadata: dict[str, Any]) -> bool:
    # Both adapters spell reasoning differently: `type` vs `extra_type`.
    return (
        metadata.get("type") == "reasoning_chunk" or metadata.get("extra_type") == "reasoning_chunk"
    )


def _is_step(metadata: dict[str, Any]) -> bool:
    return str(metadata.get("type") or "").startswith("step")


def _step_name(metadata: dict[str, Any]) -> str:
    """The step's own name (`decompose`, `intro`, …), for labelling."""
    return str(metadata.get("extra_type") or "")


def _is_tool_call(metadata: dict[str, Any]) -> bool:
    return metadata.get("type") in {"function_call", "skill_call", "tool_call"}


def _needs_break(answer: str, text: str) -> bool:
    """Whether two consecutive model utterances need a blank line between them.

    One turn is several model rounds. A round that ends to run a tool rarely
    ends with a newline, so appending the next round's text straight on turns
    "…现在进入最后的整体校验。" and "全部完成，校验通过。" into a single
    sentence — two separate statements that read as one.
    """
    if not answer or not text.strip():
        return False
    return not answer.endswith("\n") and not text.startswith("\n")


def _title_of(prompt: str) -> str:
    """A session title from the first non-blank line, or `""`.

    An image-only prompt has no text at all: taking `splitlines()[0]` on it
    raised `IndexError` after the answer was already committed, so the turn
    ended with a traceback instead of its usage summary.
    """
    for line in prompt.splitlines():
        stripped = line.strip()
        if stripped:
            return stripped[:40]
    return ""


# Strong references: a detached task with no owner can be collected before it ends.
_background: set[asyncio.Task[None]] = set()


def spawn_title_refresh(*, session_id: str, fallback: str, preset: ModelPreset) -> None:
    """Replace a first-turn fallback title in the background.

    Detached on purpose: the turn's `done` may already have gone out, so the
    result travels through `NOTIFY` rather than the run's channel.
    """
    ledger = SessionUsageProxy(session_id=session_id, stream_id=f"title:{session_id}")

    async def _run() -> None:
        memory = await load_context(session_id)
        title, usage = await generate_title(memory.messages, preset=preset, ledger=ledger)
        if title:
            await apply_title(session_id, title, only_if=fallback, usage=usage)
        elif usage is not None:
            await record_turn_usage(session_id, usage)

    task = asyncio.get_running_loop().create_task(_run())
    _background.add(task)
    task.add_done_callback(_background.discard)


def _error_text(exc: BaseException) -> str:
    """The failure plus every cause behind it.

    AmritaCore's preset fallback raises `FallbackFailed("No preset fallback
    available, exiting!")` while handling the real provider error. Reporting
    only the outer message hides the status code and the provider's body, which
    is exactly what a user needs to diagnose a wrong key or a bad model id, so
    the implicit chained exceptions are appended. When the chain does carry a
    provider error, that error leads and the gateway wrapper is left out: the
    user cannot act on "no fallback preset", only on what the provider said.
    """
    root = root_adapter_error(exc)
    # The exception and every cause behind it, outermost first.
    chain: list[BaseException] = []
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        chain.append(current)
        current = current.__cause__ or current.__context__

    def label(item: BaseException) -> str:
        return f"{type(item).__name__}: {_plain(str(item))}"

    # The gateway's "no fallback preset" wrapper says nothing the user can act on.
    chain = [item for item in chain if not isinstance(item, FallbackFailed)]
    if not chain:
        chain = [exc]
    if root is not None:
        # The provider's own error leads; its wrapper is only context.
        ordered = [root, *(item for item in chain if item is not root)]
    else:
        ordered = chain
    return "\n".join(
        label(item) if index == 0 else f"起因：{label(item)}" for index, item in enumerate(ordered)
    )


def _plain(text: str) -> str:
    """`FallbackFailed(*value)` keeps its argument as a tuple: `('msg',)`."""
    if text.startswith("('") and text.endswith("',)"):
        return text[2:-3]
    return text


def _compaction_plan(
    memory: MemoryModel, config: AmritaConfig, preset: ModelPreset
) -> tuple[int, int] | None:
    """`(folded, kept)` when this turn will fold history, else `None`.

    Asked of the same :class:`ContextCompactor` the workflow builds, with the
    same per-run config, so the notice cannot disagree with what actually
    happens: if the predicate fires here, `MANAGE_CONTEXT` is about to run.
    """
    compactor = ContextCompactor(config=config, preset=preset)
    if not compactor.should_compact(memory):
        return None
    prefix, tail = split_history(memory.messages)
    if not prefix:
        return None
    return len(prefix), len(tail)


def _compaction_outcome(
    fold_plan: tuple[int, int],
    memory: MemoryModel | None,
    previous_abstract: str,
) -> dict[str, Any]:
    """The notice that says what the fold actually did.

    The predicate only says a fold was *due*; `fold` returns `None` when the
    summarizer produced nothing, and history is then left untouched. Reporting
    the two cases differently is the difference between a status line and a
    guess.
    """
    folded, kept = fold_plan
    summary = (memory.abstract if memory is not None else "") or ""
    if summary and summary != (previous_abstract or ""):
        return {
            "type": "meta",
            "content": (
                f"已把较早的 {folded} 条消息折叠为摘要（{len(summary)} 字），保留最近 {kept} 条。"
            ),
            "metadata": {
                "type": "system",
                "extra_type": "compaction_finished",
                "folded": folded,
                "kept": kept,
                "summary_chars": len(summary),
                "summary": summary,
            },
        }
    return {
        "type": "meta",
        "content": "上下文压缩没有产出摘要，历史保持原样。",
        "metadata": {
            "type": "system",
            "extra_type": "compaction_skipped",
            "folded": folded,
            "kept": kept,
        },
    }


def _preset_for_agent(preset: ModelPreset, agent: AgentPreset | None) -> ModelPreset:
    """Apply the mode's thinking switch to the model preset.

    "The model can think" is not "this mode should think": a reasoning channel
    costs tokens and forces `tool_choice` down to `auto`, which some modes
    must keep. `None` leaves the model's own setting alone, `False` sends no
    thinking block at all — including the effort key, or the request would still
    ask for reasoning — and `True` asks for the channel even when the model
    entry does not, because the mode was set that way on purpose.
    """
    if agent is None or agent.thinking is None:
        return preset
    if not agent.thinking:
        if preset.thinking_config is None:
            return preset
        return preset.model_copy(update={"thinking_config": None})
    config = preset.thinking_config
    if config is not None and (config.thinking_type == "enabled" or config.enable_thinking):
        return preset
    base = config or ThinkingConfig(thinking_effort=None, content_mode="optional")
    return preset.model_copy(
        update={"thinking_config": base.model_copy(update={"thinking_type": "enabled"})}
    )


async def _iter_events(
    *,
    session_id: str,
    user_input: str,
    settings: AppSettings,
    preset: ModelPreset,
    agent: AgentPreset | None = None,
    attachments: list[dict[str, Any]] | None = None,
    requested_access: str | None = None,
    draft: TurnDraft | None = None,
    channel: StreamChannel | None = None,
) -> AsyncGenerator[dict[str, Any], None]:
    fallback_watch.start_turn()

    # The mode's thinking switch wins over the model entry, for compaction and the request alike.
    preset = _preset_for_agent(preset, agent)
    catalog = await CapabilityCatalog.collect(
        settings, agent, requested_access=requested_access, session_id=session_id
    )
    workflow = WORKFLOWS.require(
        (agent.workflow if agent else None) or settings.active_workflow or DEFAULT_WORKFLOW
    )
    agent_name = agent.name if agent else "standard"
    draft = draft or TurnDraft(session_id=session_id)
    draft.workflow = workflow.name
    draft.agent_name = agent_name
    billing = SessionBillingBackend(session_id)
    started_at = time.time()
    content = build_user_content(user_input, attachments or [])

    # The scratch directory must exist before the prompt names it.
    if agent is not None and agent.memory == "session":
        session_memory.ensure(session_id)

    run_config = for_run()
    # Peek first: "compacting" must be announced before the fold inside the request.
    preview: MemoryModel | None = None
    fold_plan: tuple[int, int] | None = None
    try:
        preview = await load_context(session_id)
        fold_plan = _compaction_plan(preview, run_config, preset)
    except Exception:  # pragma: no cover - an unreadable context is not fatal here
        preview = None
        fold_plan = None
    compaction_reported = False

    async def announce_retry(exc: BaseException, attempt: int, delay: float) -> None:
        """Tell the user a request failed and is being retried, and keep it in the trace.

        Runs inside the chat object's task, outside the event loop the turn is
        iterating, so the notice goes through the stream the same way Core's own
        metadata does; the loop records it like any other meta event.
        """
        # The provider's own error, one line: the pill shows it truncated.
        reason = _error_text(exc).splitlines()[0] or type(exc).__name__
        notice = f"模型请求失败（{reason}），{delay:.1f} 秒后重试（第 {attempt} 次）…"
        await chat.io_stream.yield_response(
            MessageWithMetadata(
                content=notice,
                metadata=_RetryEventMetadata(
                    type="system",
                    extra_type="retry",
                    message=notice,
                    attempt=attempt,
                ),
            )
        )

    retry_middleware = None
    if settings.request_retry_enabled and settings.request_retry_max > 0:
        retry_middleware = make_retry_middleware(
            int(settings.request_retry_max), announce_retry, backoff_base=0.0
        )

    chat = ChatObject(
        train={"role": "system", "content": _system_prompt(settings, agent, session_id)},
        user_input=content,
        session_id=session_id,
        preset=preset,
        # A per-run config copy keeps a budget change inside this session.
        config=run_config,
        train_template=agent.resolved_template() if agent else DEFAULT_TEMPLATE,
        agent_strategy=workflow.strategy,
        # `None` keeps AmritaCore's default graph; the step workflow passes its own.
        workflow=workflow.pipeline,
        backend=BackendSlots(
            SessionAbilityBackend(preset, catalog),
            SessionMemoryBackend(session_id),
            billing,
        ),
        backend_options=DatabackendOptions(skip_mcp_fetch=False, skip_tools_fetch=False),
        exception_ignored=EXCEPTION_IGNORED,
        middleware=retry_middleware,
    )

    if channel is not None:
        # Publish early so stops can find this stream before its first event.
        channel.stream = chat.io_stream
        channel.inject = workflow.inject

    yield {
        "type": "start",
        "session_id": session_id,
        "agent": agent_name,
        "workflow": workflow.name,
        "workflow_title": workflow.title,
        "workflow_mode": workflow.mode,
        "workflow_mode_label": workflow.mode_label,
        "preset": preset.name,
        "model": preset.model,
        "tools": catalog.tool_count(),
        "access": catalog.access_mode,
        "access_label": ACCESS_LABELS.get(catalog.access_mode, catalog.access_mode),
        "inject": workflow.inject.to_public(),
    }

    if fold_plan is not None:
        yield {
            "type": "meta",
            "content": (
                f"正在压缩上下文：把较早的 {fold_plan[0]} 条消息折叠成摘要，"
                f"保留最近 {fold_plan[1]} 条。"
            ),
            "metadata": {
                "type": "system",
                "extra_type": "compaction_started",
                "folded": fold_plan[0],
                "kept": fold_plan[1],
            },
        }

    # Keep state on the draft because cancellation closes this generator and discards its locals.
    trace = draft.trace
    last_rounds = 0
    # Two model rounds are two utterances; gluing them reads as one sentence.
    pending_break = False

    def announce_compaction() -> dict[str, Any]:
        """The compaction outcome, also kept in the transcript.

        Recording it is what lets the UI mark the read-only boundary after a
        reload; without it the line between folded history and new turns would
        exist only in the live stream.
        """
        assert fold_plan is not None
        notice = _compaction_outcome(
            fold_plan,
            chat._di_memory.memory,
            preview.abstract if preview is not None else "",
        )
        trace_event(trace, notice["content"], notice["metadata"])
        return notice

    async with chat.begin():
        async for item in chat.io_stream.get_response_generator():
            if isinstance(item, MessageWithMetadata):
                payload = _serialize_meta(item)
                metadata = payload["metadata"]
                if _is_reasoning(metadata):
                    # Reasoning is always streamed and persisted; the UI decides how loud it is.
                    trace_reasoning(trace, payload["content"])
                    yield {"type": "reasoning", "text": payload["content"]}
                    continue
                if metadata.get("type") == "error":
                    # Keep the failure so the bubble still explains itself after a reload.
                    draft.error = str(metadata.get("error") or payload["content"])
                # Anything that is not text ends the current utterance.
                pending_break = True
                if _is_step(metadata):
                    draft.steps += 1
                    draft.close_section(_step_name(metadata))
                if _is_tool_call(metadata):
                    # Deduplicate call events by tool_id.
                    tool_id = str(metadata.get("tool_id") or "")
                    if tool_id and tool_id not in draft.counted_tools:
                        draft.counted_tools.add(tool_id)
                        draft.tool_calls += 1
                # Preserve arrival order and reopen reasoning only after an intervening tool call.
                trace_event(trace, payload["content"], metadata)
                yield {"type": "meta", **payload}
                rounds = len(billing.records)
                if rounds != last_rounds:
                    last_rounds = rounds
                    yield {"type": "usage", "usage": _live_usage(billing.records)}
                    if fold_plan is not None and not compaction_reported:
                        # The first request follows `MANAGE_CONTEXT`, confirming the fold.
                        compaction_reported = True
                        yield announce_compaction()
                continue

            text = (
                str(item.get_content())
                if isinstance(item, MessageContent)
                else item
                if isinstance(item, str)
                else str(item)
            )
            if not text:
                continue
            if pending_break:
                pending_break = False
                if _needs_break(draft.answer_text, text):
                    draft.answer.append("\n\n")
                    trace_text(trace, "\n\n")
                    yield {"type": "delta", "text": "\n\n"}
            now = time.time()
            draft.first_delta_at = draft.first_delta_at or now
            draft.last_delta_at = now
            draft.answer.append(text)
            trace_text(trace, text)
            yield {"type": "delta", "text": text}

    # A failure that left the agent loop surfaces only here, not in the consumer generator.
    await chat

    if fold_plan is not None and not compaction_reported:
        # No request completed, so the outcome was never announced.
        compaction_reported = True
        yield announce_compaction()

    finished_at = time.time()
    answer = draft.answer_text

    usage = summarize(
        billing.records,
        started_at=started_at,
        finished_at=finished_at,
        first_delta_at=draft.first_delta_at,
        last_delta_at=draft.last_delta_at,
        fallback_usage=chat._di_resp.extra_usage,
        context_messages=len(chat._di_memory.memory.messages) if chat._di_memory.memory else None,
        max_context=resolve_max_context(preset, get_config()),
        rounds=max(1, len(billing.records)),
        steps=draft.steps,
        tool_calls=draft.tool_calls,
        workflow=workflow.name,
        agent=agent_name,
        preset=preset.name,
        model=preset.model,
        error=draft.error,
    )

    # Treat trace as content so a stopped turn's notice remains in the transcript.
    if answer or draft.error or trace:
        draft.settle_sections()
        entry = HistoryEntry(
            role="assistant",
            content=answer,
            trace=trace,
            sections=draft.sections,
            error=draft.error,
            usage=usage,
            steps=draft.steps,
            tool_calls=draft.tool_calls,
            workflow=workflow.name,
            agent=agent_name,
        )
        # Publish the id so the client's bubble can adopt it and a fork can address it.
        draft.entry_id = entry.id
        await append_history(session_id, entry)
        draft.history_written = True

    totals, meta = await record_turn_usage(session_id, usage)
    draft.committed = True
    # Graceful stops do not cancel the turn; the strategy's round-boundary flag records them.
    if channel is not None and channel.stop_requested:
        draft.stopped = True
    fallback_title: str | None = None
    if meta is not None:
        if meta.title in {"", "新会话"}:
            fallback_title = _title_of(user_input)
            if fallback_title:
                meta.title = fallback_title
        meta.preset = preset.name
        meta.agent = agent_name
        await save_meta(meta)
    # A first title from the model is nicer, but it must not delay the answer
    # or replace what a stopped turn already recorded.
    if (
        fallback_title is not None
        and not draft.stopped
        and draft.error is None
        and channel is not None
    ):
        spawn_title_refresh(
            session_id=session_id,
            fallback=fallback_title,
            preset=preset,
        )
    yield {
        "type": "turn_end",
        "usage": usage.to_public(),
        "totals": totals.to_public(),
        "title": meta.title if meta else None,
        "message_count": meta.message_count if meta else None,
        "workflow": workflow.name,
        "agent": agent_name,
        "stopped": draft.stopped,
        "entry_id": draft.entry_id,
    }


def _live_usage(records: list[Any]) -> dict[str, Any]:
    """Mid-run counter: what this turn has spent so far."""
    return {
        "prompt_tokens": sum(record.prompt_tokens for record in records),
        "completion_tokens": sum(record.completion_tokens for record in records),
        "total_tokens": sum(record.total_tokens for record in records),
        "requests": len(records),
    }


async def _run_command(
    channel: StreamChannel,
    *,
    session_id: str,
    settings: AppSettings,
    match: CommandMatch,
) -> None:
    """Run one slash command inside the turn's stream.

    Not a plugin hook and not an agent run: no preset, no tools, no budget. The
    user message is already in history, and whatever the handler emits becomes
    this turn's assistant entry — so `/compact` survives a reload as a step
    in the transcript rather than a notice that scrolled away.
    """
    spec = COMMANDS.require(match.name)
    context = CommandContext(
        session_id=session_id,
        args=match.args,
        settings=settings,
        channel=channel,
    )
    text = ""
    try:
        text = (await spec.handler(context)) or ""
    except Exception as exc:
        logger.opt(exception=exc).error(f"Command /{spec.name} failed")
        text = f"指令 /{spec.name} 执行失败：{type(exc).__name__}: {exc}"
        await context.emit(text, {"type": "system", "extra_type": "command_failed"})

    entry: HistoryEntry | None = None
    if text or context.events:
        entry = HistoryEntry(
            role="assistant",
            content=text,
            trace=[
                {
                    "kind": "event",
                    "content": event["content"],
                    "metadata": event["metadata"],
                }
                for event in context.events
            ],
            workflow="command",
            agent=spec.name,
        )
        await append_history(session_id, entry)
    await bump_session(session_id)
    summary = {
        "type": "turn_end",
        "usage": None,
        "totals": None,
        "title": None,
        "message_count": None,
        "workflow": "command",
        "agent": spec.name,
        "stopped": False,
        "entry_id": entry.id if entry is not None else None,
    }
    channel.turn_summary = summary
    await channel.publish(summary)


async def _finalize_stopped(
    channel: StreamChannel,
    draft: TurnDraft,
    user_input: str,
    attachments: list[dict[str, Any]] | None,
) -> None:
    """Write a cut-off turn to disk, then close its turn.

    Nothing here may propagate: the caller is on its way out because of a
    cancellation, and a failure while saving must not replace the stop with a
    different error.
    """
    try:
        if not draft.committed:
            await _commit_interrupted(draft, user_input, attachments)
        # Keep only what the turn actually produced; there is no reply to invent for a stop.
        if not draft.history_written and (draft.answer_text or draft.error or draft.trace):
            draft.settle_sections()
            entry = HistoryEntry(
                role="assistant",
                content=draft.answer_text,
                trace=draft.trace,
                sections=draft.sections,
                error=draft.error,
                steps=draft.steps,
                tool_calls=draft.tool_calls,
                workflow=draft.workflow,
                agent=draft.agent_name,
            )
            draft.entry_id = entry.id
            await append_history(draft.session_id, entry)
            draft.history_written = True
    except Exception as exc:  # pragma: no cover - best effort on the way out
        logger.opt(exception=exc).error("Failed to save a stopped turn")

    summary = {
        "type": "turn_end",
        "usage": None,
        "totals": None,
        "title": None,
        "message_count": None,
        "workflow": draft.workflow,
        "agent": draft.agent_name,
        "stopped": True,
        "entry_id": draft.entry_id,
    }
    channel.turn_summary = summary
    with suppress(asyncio.CancelledError, Exception):
        await channel.publish(summary)


async def run_turn(
    channel: StreamChannel,
    *,
    session_id: str,
    user_input: str,
    settings: AppSettings,
    preset: ModelPreset | None,
    agent: AgentPreset | None = None,
    attachments: list[dict[str, Any]] | None = None,
    requested_access: str | None = None,
) -> None:
    """Execute one turn, publishing every event into `channel`.

    Nothing in here depends on a live socket: a browser that navigates away
    mid-answer only stops reading. Reconnect and the buffer replays. Plugin
    events are emitted here (and only here), so a hook cannot fire for a run
    that never started.

    A message that names a registered slash command is answered by that
    command instead of the agent: it needs no preset, no API key and no tools.
    """
    command = COMMANDS.match(user_input)
    if command is not None:
        await append_history(
            session_id,
            HistoryEntry(
                role="user",
                content=user_input,
                attachments=list(attachments or []),
            ),
        )
        await _run_command(channel, session_id=session_id, settings=settings, match=command)
        return

    if preset is None:
        # Defensive: the socket resolves a preset before starting a real turn.
        await channel.publish({"type": "error", "message": "这一轮没有可用的模型"})
        await channel.publish({"type": "turn_end", "usage": None, "totals": None, "stopped": False})
        return

    await events.emit(
        events.RUN_START,
        session_id=session_id,
        agent=agent.name if agent else "standard",
        preset=preset.name,
    )
    user_entry = HistoryEntry(
        role="user",
        content=user_input,
        attachments=list(attachments or []),
        # Prompt index an edit rolls back to; text matching could cut the wrong message.
        context_start=len((await load_context(session_id)).messages),
    )
    await append_history(session_id, user_entry)
    draft = TurnDraft(session_id=session_id, agent_name=agent.name if agent else "standard")
    error: str | None = None
    try:
        async for event in _iter_events(
            session_id=session_id,
            user_input=user_input,
            settings=settings,
            preset=preset,
            agent=agent,
            attachments=attachments,
            requested_access=requested_access,
            draft=draft,
            channel=channel,
        ):
            if event["type"] == "start":
                # The prompt is on disk; hand the client its real id for the optimistic bubble.
                event = {**event, "entry_id": user_entry.id}
            if event["type"] == "error":
                error = str(event.get("message"))
            if event["type"] == "turn_end":
                channel.turn_summary = event
            await channel.publish(event)
    except asyncio.CancelledError:
        # The draft preserves partial output after an immediate stop closes the generator.
        draft.stopped = True
        await _finalize_stopped(channel, draft, user_input, attachments)
        raise
    except Exception as exc:
        logger.opt(exception=exc).error("Agent run failed")
        error = _error_text(exc)
        # What the PRESET_FALLBACK matcher saw, when the cause was not chained.
        cause = fallback_watch.describe()
        if cause and cause not in error:
            error = f"{error}\n起因：{cause}"
        # Keep the finished tool rounds for the next turn; the transcript gets the failure.
        saved = await _commit_failed(draft, user_input, attachments)
        if draft.trace or draft.answer_text:
            draft.settle_sections()
            entry = HistoryEntry(
                role="assistant",
                content=draft.answer_text,
                trace=draft.trace,
                sections=draft.sections,
                error=error,
                steps=draft.steps,
                tool_calls=draft.tool_calls,
                workflow=draft.workflow,
                agent=draft.agent_name,
            )
            draft.entry_id = entry.id
            await append_history(session_id, entry)
            draft.history_written = True
        if saved:
            error = f"{error}\n\n本轮已完成的工具调用已保存，下一轮会在此基础上继续。"
        meta = await get_meta(session_id)
        if meta is not None:
            meta.message_count += 1
            if agent is not None:
                meta.agent = agent.name
            await save_meta(meta)
        await channel.publish(
            {
                "type": "error",
                "message": error,
                "entry_id": draft.entry_id,
                "progress_saved": saved,
            }
        )
    finally:
        fallback_watch.stop_turn()
        channel.stream = None
        await events.emit(
            events.RUN_END,
            session_id=session_id,
            agent=agent.name if agent else "standard",
            workflow=(
                (agent.workflow if agent else None) or settings.active_workflow or DEFAULT_WORKFLOW
            ),
            error=error,
            stopped=draft.stopped,
        )


async def run_once(
    *, session_id: str, user_input: str, settings: AppSettings, preset: ModelPreset
) -> str:
    """Non-streaming helper used by tests and the CLI."""
    return "".join(
        [
            event["text"]
            async for event in _iter_events(
                session_id=session_id,
                user_input=user_input,
                settings=settings,
                preset=preset,
            )
            if event["type"] == "delta"
        ]
    )


__all__ = [
    "SessionAbilityBackend",
    "SessionMemoryBackend",
    "TurnUsage",
    "run_once",
    "run_turn",
]
