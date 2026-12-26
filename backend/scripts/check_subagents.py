"""Exercise the real plugin API with a deterministic asynchronous runner."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import Any, cast
from unittest.mock import AsyncMock, Mock, patch

from amrita_core.tools.models import ToolContext

from app.capabilities import ToolRunContext
from app.core.settings import AppSettings
from app.plugins import PluginRuntime
from app.plugins.subagents import install_subagent_plugin
from app.runtime.subagents import MANAGER, SubagentConfig


async def check() -> None:
    runtime = PluginRuntime()
    install_subagent_plugin(runtime)
    snapshot = await runtime.activate()
    (source,) = snapshot.tool_sources
    assert source.name == "subagents" and snapshot.configs["subagents"] is SubagentConfig
    tools = {tool.data.function.name: tool for tool in source.build(None)}
    assert len(tools) == 5
    config = SubagentConfig(
        max_concurrency=2, max_tasks_per_turn=5, max_result_chars=256, timeout_seconds=600
    )

    async def call(tool: str, session: str = "A", **data: str) -> Any:
        assert tools[tool].custom_run
        invoke = cast(Callable[[ToolContext], Awaitable[object]], tools[tool].func)
        ctx = ToolRunContext(data=data, ctx=Mock(), settings=AppSettings(), session_id=session)
        result = await invoke(ctx)
        assert isinstance(result, str), result
        return result if result.startswith("error:") else json.loads(result)

    reached_limit, release = asyncio.Event(), asyncio.Event()
    calls: list[str] = []

    async def runner(agent_id: str, task: str) -> str:
        assert not MANAGER.active("A")
        assert (await call("spawn_agent", task="nested")).startswith("error:")
        calls.append(task)
        if len(calls) == 2:
            reached_limit.set()
        await release.wait()
        if task == "fail":
            raise RuntimeError("deliberate failure")
        if task == "hang":
            await asyncio.Event().wait()
        return f"answer {task}" + "x" * 300

    try:
        with patch("app.plugins.subagents.load_config", AsyncMock(return_value=config)):
            assert (await call("spawn_agent", task="inactive")).startswith("error:")
            with MANAGER.turn("A", runner, scope="workspace"):
                one = (await call("spawn_agent", task="first", name="Alice"))["agent_id"]
                two = (await call("spawn_agent", task="second"))["agent_id"]
                three = (await call("spawn_agent", task="third"))["agent_id"]
                await asyncio.wait_for(reached_limit.wait(), 2)
                assert len(calls) == 2 and len(await call("list_agents")) == 3
                assert not await MANAGER.cancel("B", two)
                with MANAGER.turn("B", runner):
                    assert not await call("list_agents", session="B")
                    for op in ("wait_agent", "close_agent", "send_message"):
                        assert (await call(op, session="B", agent_id=one, message="no")).startswith(
                            "error:"
                        )
                await call("send_message", agent_id=one, message="follow-up")
                assert (await call("close_agent", agent_id=three))["ok"]
                assert (await call("wait_agent", agent_id=three))["status"] == "cancelled"
                bad = (await call("spawn_agent", task="fail"))["agent_id"]
                assert (await call("spawn_agent", task="over budget")).startswith("error:")
                release.set()
                result = await call("wait_agent", agent_id=one)
                assert result["status"] == "completed" and len(result["result"]) == 256
                assert result["result"].startswith("answer follow-up")
                assert (await call("wait_agent", agent_id=bad))["status"] == "failed"
                assert "third" not in calls
                await MANAGER.join("A")
            with MANAGER.turn("A", runner, scope="workspace"):
                await call("send_message", agent_id=one, message="resume")
                await MANAGER.join("A")
                assert "answer follow-up" in calls[-1] and calls[-1].endswith("resume")
                config.timeout_seconds = 1
                slow = (await call("spawn_agent", task="hang"))["agent_id"]
                assert (await call("wait_agent", agent_id=slow))["status"] == "failed"
                active = (await call("spawn_agent", task="hang"))["agent_id"]
                await MANAGER.cancel_running("A")
                assert (await MANAGER.wait("A", active))["status"] == "cancelled"
                assert (await MANAGER.wait("A", one))["status"] == "completed"
                assert (await call("spawn_agent", task="after stop")).startswith("error:")
            with MANAGER.turn("A", runner, scope="other"):
                assert not MANAGER.describe("A")
                assert (await call("send_message", agent_id=one, message="no")).startswith("error:")
                await call("spawn_agent", task="hang")
            assert MANAGER.describe("A")[0]["status"] == "cancelled"
            await MANAGER.close_session("A")
            assert not MANAGER.describe("A")
    finally:
        await MANAGER.shutdown()
        await runtime.deactivate()
    print(
        "Subagent plugin, isolation, concurrency, limits, follow-ups, cancellation and lifecycle OK"
    )


if __name__ == "__main__":
    asyncio.run(check())
