"""MCP configuration is local to AmritaGO; only the handshakes run in background."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Literal
from uuid import NAMESPACE_URL, uuid4, uuid5

from amrita_core.tools.mcp import MCPClient, MultiClientManager
from amrita_sense.logging import logger
from pydantic import BaseModel, Field, model_validator

from app.core.config import PATHS
from app.core.storage import read_json, write_json


class MCPServer(BaseModel):
    id: str = Field(default_factory=lambda: uuid4().hex)
    name: str = Field(min_length=1)
    transport: str = Field(min_length=1)
    enabled: bool = True
    scope: Literal["global", "workspace"] = "global"
    workspace: str | None = None
    connecting: bool = False
    connected: bool = False
    error: str | None = None
    tools: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def normalize(self) -> MCPServer:
        if self.scope == "workspace":
            if not self.workspace or not Path(self.workspace).is_absolute():
                raise ValueError("工作区服务必须绑定到绝对路径")
            self.workspace = str(Path(self.workspace).resolve())
        else:
            self.workspace = None
        return self


class MCPRegistry(BaseModel):
    servers: list[MCPServer] = Field(default_factory=list)


async def _close_safely(name: str, resource: MCPClient | MultiClientManager) -> None:
    # FastMCP can re-raise a failed handshake when closing the session runner.
    try:
        await asyncio.wait_for(resource.aclose(), timeout=5)
    except Exception as exc:
        logger.warning(f"MCP {name!r}: cleanup failed ({type(exc).__name__})")


class MCPRuntime:
    """Serialize local edits, never network I/O. A task may publish only if still current."""

    def __init__(self) -> None:
        self._managers: dict[str, MultiClientManager] = {}
        self._lock = asyncio.Lock()
        self._servers: dict[str, MCPServer] = {}
        self._connecting: dict[str, asyncio.Task[None]] = {}
        self._retired: set[asyncio.Task[None]] = set()

    def get(self, key: str) -> MCPServer | None:
        # Legacy routes named global servers; never guess a workspace from a name.
        return self._servers.get(key) or next(
            (s for s in self._servers.values() if s.workspace is None and s.name == key), None
        )

    def manager_for(self, key: str) -> MultiClientManager | None:
        server = self.get(key)
        return self._managers.get(server.id) if server else None

    def pending(self, keys: set[str]) -> dict[str, asyncio.Task[None]]:
        return {key: task for key, task in self._connecting.items() if key in keys}

    def _retire(self, server: MCPServer) -> None:
        task = self._connecting.pop(server.id, None)
        if task:
            task.cancel()
        elif manager := self._managers.pop(server.id, None):
            task = asyncio.create_task(_close_safely(server.name, manager))
        if task:
            self._retired.add(task)
            task.add_done_callback(self._retired.discard)
        server.connecting = server.connected = False
        server.tools = []
        server.error = None

    async def load(self) -> list[MCPServer]:
        raw = await read_json(PATHS.mcp, {"servers": []}) or {}
        await self.shutdown()
        self._servers.clear()
        for entry in raw.get("servers", []):
            try:
                server = MCPServer.model_validate(entry)
                if "id" not in entry:
                    server.id = uuid5(NAMESPACE_URL, f"mcp:{server.workspace}:{server.name}").hex
                server.connecting = server.connected = False
                server.tools = []
                server.error = None
                if server.id in self._servers or self._duplicate(server):
                    raise ValueError("duplicate MCP server")
                self._servers[server.id] = server
            except ValueError:
                logger.warning("Ignoring an invalid MCP server entry")
        return self.list_servers()

    async def persist(self) -> None:
        registry = MCPRegistry(servers=self.list_servers())
        # Runtime status is never authoritative across restarts. Do not write it from workers.
        await write_json(
            PATHS.mcp,
            registry.model_dump(
                exclude={"servers": {"__all__": {"connecting", "connected", "error", "tools"}}}
            ),
        )

    def list_servers(self, workspace: str | None = None) -> list[MCPServer]:
        return [
            s
            for s in self._servers.values()
            if workspace is None or s.workspace in (None, workspace)
        ]

    def connected_names(self) -> list[str]:
        return [s.name for s in self._servers.values() if s.connected]

    def _duplicate(self, server: MCPServer) -> bool:
        return any(
            s.id != server.id and s.workspace == server.workspace and s.name == server.name
            for s in self._servers.values()
        )

    async def upsert(self, server: MCPServer, *, replace: str | None = None) -> MCPServer:
        async with self._lock:
            if replace is not None:
                old = self.get(replace)
                if old is None:
                    raise KeyError(replace)
                server.id = old.id
            if self._duplicate(server):
                raise ValueError("此作用域已有同名 MCP 服务")
            if old := self._servers.get(server.id):
                self._retire(old)
            self._servers[server.id] = server
            await self.persist()
            return server

    async def remove(self, key: str) -> bool:
        async with self._lock:
            server = self.get(key)
            if not server:
                return False
            self._retire(server)
            del self._servers[server.id]
            await self.persist()
            return True

    async def set_enabled(self, key: str, enabled: bool) -> MCPServer | None:
        async with self._lock:
            server = self.get(key)
            if server:
                self._retire(server)
                server.enabled = enabled
                await self.persist()
                if enabled:
                    self.start(server.id)
            return server

    def start(self, key: str) -> MCPServer | None:
        server = self.get(key)
        if server is None or not server.enabled:
            return server
        self._retire(server)
        server.connecting = True
        self._connecting[server.id] = asyncio.create_task(
            self._connect(server), name=f"mcp:{server.id}"
        )
        return server

    async def _connect(self, server: MCPServer) -> None:
        client = None
        task = asyncio.current_task()
        try:
            manager = MultiClientManager()
            client = MCPClient(server.transport, name=server.name)
            await asyncio.wait_for(manager.register(client), timeout=60)
            if self._connecting.get(server.id) is task:
                server.tools = list(manager.tools_manager.get_tools())
                self._managers[server.id] = manager
                server.connected = True
                client = None  # manager now owns it
        except Exception as exc:
            if self._connecting.get(server.id) is task:
                server.error = f"{type(exc).__name__}: {exc}"
                logger.warning(f"MCP {server.name!r}: connection failed ({type(exc).__name__})")
        finally:
            if self._connecting.get(server.id) is task:
                del self._connecting[server.id]
                server.connecting = False
            if client is not None:
                if task is not None and task not in self._retired:
                    self._retired.add(task)
                    task.add_done_callback(self._retired.discard)
                await _close_safely(server.name, client)

    async def connect(self, key: str) -> MCPServer | None:
        server = self.start(key)
        if server and server.connecting:
            await asyncio.shield(self._connecting[server.id])
        return server

    def start_enabled(self) -> None:
        for server in self.list_servers():
            if server.enabled and not (server.connected or server.connecting):
                self.start(server.id)

    async def connect_enabled(self) -> list[MCPServer]:
        self.start_enabled()
        await asyncio.gather(*self._connecting.values(), return_exceptions=True)
        return [s for s in self.list_servers() if s.enabled]

    async def shutdown(self) -> None:
        async with self._lock:
            for server in self.list_servers():
                self._retire(server)
            retired = list(self._retired)
        await asyncio.gather(*retired, return_exceptions=True)


RUNTIME = MCPRuntime()


def server_payload(server: MCPServer) -> dict[str, Any]:
    return server.model_dump()
