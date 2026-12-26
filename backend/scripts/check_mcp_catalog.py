"""Check Core 1.8 logical MCP routing, per-run filters and cleanup offline."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any, cast
from unittest.mock import AsyncMock, patch

from amrita_core.tools.manager import ToolsManager
from amrita_core.tools.mcp import MCPClient, MultiClientManager
from amrita_core.tools.models import (
    FunctionDefinitionSchema,
    FunctionParametersSchema,
    ToolFunctionSchema,
)

from app.agents import AgentPreset
from app.capabilities import CapabilityCatalog, MCPSource
from app.capabilities.mcp_runtime import RUNTIME, MCPRuntime, MCPServer
from app.core.settings import AppSettings


def preloaded(transport: str, *, name: str) -> MCPClient:
    schema = ToolFunctionSchema(
        type="function",
        function=FunctionDefinitionSchema(
            name="check_remote",
            description=name,
            parameters=FunctionParametersSchema(type="object", properties={}, required=[]),
        ),
    )
    client = MCPClient(transport, name=name, preloaded_tools=[schema])
    client.simple_call = AsyncMock(return_value=name)
    return client


async def check_failed_handshake() -> None:
    runtime = MCPRuntime()
    transport = "http://127.0.0.1:1/mcp"
    broken = preloaded(transport, name="broken")
    broken.aclose = AsyncMock(side_effect=RuntimeError("cleanup failed"))
    register = MultiClientManager.register

    async def register_one(manager, client):
        if client is broken:
            raise ValueError("handshake failed")
        await register(manager, client)

    with (
        patch.object(runtime, "persist", AsyncMock()),
        patch.object(MultiClientManager, "register", register_one),
        patch(
            "app.capabilities.mcp_runtime.MCPClient",
            side_effect=[broken, preloaded(transport, name="healthy")],
        ),
    ):
        for name in ("broken", "healthy"):
            await runtime.upsert(MCPServer(name=name, transport=transport))
        failed, healthy = await runtime.connect_enabled()
        broken.aclose.assert_awaited_once()
        assert failed.error == "ValueError: handshake failed"
        assert not failed.connected and not failed.tools and not runtime.manager_for("broken")
        assert healthy.connected and runtime.connected_names() == ["healthy"]
        await runtime.shutdown()


async def check() -> None:
    await check_failed_handshake()
    transport = "http://127.0.0.1:1/mcp"
    with (
        patch.object(RUNTIME, "persist", AsyncMock()),
        patch("app.capabilities.mcp_runtime.MCPClient", preloaded),
    ):
        for name in ("one", "two"):
            await RUNTIME.upsert(MCPServer(name=name, transport=transport))
            server = await RUNTIME.connect(name)
            assert server and server.connected and server.tools == ["check_remote"], server
        sources = tuple(
            MCPSource(
                name=s.name,
                transport=s.transport,
                enabled=True,
                connected=True,
                tools=tuple(s.tools),
            )
            for s in RUNTIME.list_servers()
        )
        assert not ToolsManager().has_tool("check_remote")
        settings = AppSettings(enabled_mcp=["two"])
        for mode in ("readonly", "workspace"):
            scoped = CapabilityCatalog(settings=settings, mcp=sources, access_mode=mode)
            assert not scoped.build_mcp_view().clients and not scoped.allowed_tools()
        blocked = CapabilityCatalog(
            settings=settings,
            mcp=sources,
            access_mode="full",
            agent=AgentPreset(name="a", title="a", tools=[]),
        )
        assert not blocked.allowed_tools() and not blocked.build_mcp_view().clients
        first = CapabilityCatalog(settings=settings, mcp=sources, access_mode="full")
        second = CapabilityCatalog(settings=settings, mcp=sources, access_mode="full")
        first.build_tools().disable_tool("mcp_two_check_remote")
        assert not first.build_mcp_view().clients
        view = second.build_mcp_view()
        assert not view.tools_manager.is_concurrency_safe("mcp_two_check_remote", {})
        assert view.get_client_by_name("one") is None and view.get_client_by_name("two")
        tool = view.tools_manager.get_tool("mcp_two_check_remote")
        assert tool and not tool.custom_run
        invoke = cast(Callable[[dict[str, Any]], Awaitable[object]], tool.func)
        assert await invoke({}) == "two"
        both = CapabilityCatalog(settings=AppSettings(), mcp=sources, access_mode="full")
        for name in ("one", "two"):
            tool = both.build_tools().get_tool(f"mcp_{name}_check_remote")
            assert tool and not tool.custom_run
            invoke = cast(Callable[[dict[str, Any]], Awaitable[object]], tool.func)
            assert await invoke({}) == name
        assert await RUNTIME.remove("two") and RUNTIME.manager_for("two") is None
        assert RUNTIME.manager_for("one")
        await RUNTIME.shutdown()
        assert not RUNTIME.connected_names() and not RUNTIME.manager_for("one")
    print("MCP logical routing, tool isolation, concurrency and cleanup OK")


if __name__ == "__main__":
    asyncio.run(check())
