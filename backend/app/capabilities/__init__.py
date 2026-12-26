"""Capability composition at the AmritaCore backend boundary.

Each run gets a fresh `MultiToolsManager` built from the active plugin
snapshot: presets filter tools by glob, MCP servers by glob, and skills by the
global switch. Nothing is registered into AmritaCore's global managers.
"""

from __future__ import annotations

import asyncio
import fnmatch
import re
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, cast

from amrita_core.tools.manager import MultiToolsManager
from amrita_core.tools.mcp import MultiClientManager
from amrita_core.tools.models import ToolContext, ToolData
from amrita_sense.logging import logger

from app.capabilities.mcp_runtime import RUNTIME as MCP
from app.capabilities.permissions import ACCESS_MODES, narrow, tool_allowed_for_mode
from app.capabilities.skills import SkillInfo, discover_skills_sync
from app.core.workspaces import tool_workspace
from app.plugins import PLUGINS, MCPDeclaration, PluginInfo
from app.runtime.workflows import WORKFLOWS, WorkflowSpec

# Deferred type imports avoid a cycle through `app.agents.permissions`.
if TYPE_CHECKING:
    from app.agents import AgentPreset
    from app.core.settings import AppSettings


@dataclass(frozen=True)
class MCPSource:
    name: str
    transport: str
    enabled: bool
    connected: bool
    tools: tuple[str, ...] = ()
    server_id: str = ""
    workspace: str | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "transport": self.transport,
            "enabled": self.enabled,
            "connected": self.connected,
            "tools": list(self.tools),
            "id": self.server_id,
            "workspace": self.workspace,
            "scope": "workspace" if self.workspace else "global",
        }


@dataclass(frozen=True)
class ToolBuildContext:
    settings: AppSettings
    agent: AgentPreset | None
    skills: tuple[SkillInfo, ...] = ()
    mcp: tuple[MCPSource, ...] = ()
    access_mode: str = "workspace"
    # Session the run belongs to, for sources that keep per-conversation state.
    session_id: str | None = None


@dataclass
class ToolRunContext(ToolContext):
    """AmritaCore's tool context plus the run the tool belongs to.

    The base type carries only the arguments and the strategy context, so a
    tool could not resolve the configured workspace, reach the session stream
    to ask for confirmation, or enforce the access mode.
    """

    settings: AppSettings
    session_id: str = ""
    access_mode: str = "workspace"


def _bind_run_context(
    tool: ToolData,
    settings: AppSettings,
    session_id: str | None,
    access_mode: str,
) -> ToolData:
    """Attach the run's settings, session and access mode to what a tool receives."""
    if not tool.custom_run:
        return tool
    # `custom_run` selects the context-style signature from Core's function union.
    context_func = cast(Callable[[ToolContext], Awaitable[str | None]], tool.func)
    dict_func = cast(Callable[[dict[str, Any]], Awaitable[str]], tool.func)

    async def bound(raw: ToolContext | dict[str, Any]) -> str | None:
        # Forward dict inputs unchanged if Core's `custom_run` contract changes.
        if not isinstance(raw, ToolContext):
            return await dict_func(raw)
        return await context_func(
            ToolRunContext(
                data=raw.data,
                ctx=raw.ctx,
                settings=settings,
                session_id=session_id or "",
                access_mode=access_mode,
            )
        )

    return tool.model_copy(update={"func": bound})


@dataclass
class CapabilityCatalog:
    settings: AppSettings
    agent: AgentPreset | None = None
    skills: tuple[SkillInfo, ...] = ()
    mcp: tuple[MCPSource, ...] = ()
    # Effective access mode for this run (readonly / workspace / full).
    access_mode: str = "workspace"
    session_id: str | None = None
    # Delegated runs can only instantiate the built-in file reader factory.
    delegated: bool = False
    _tools: MultiToolsManager | None = field(default=None, repr=False)
    _mcp_owners: dict[str, tuple[str, MultiClientManager]] = field(default_factory=dict, repr=False)

    @classmethod
    async def collect(
        cls,
        settings: AppSettings,
        agent: AgentPreset | None = None,
        requested_access: str | None = None,
        session_id: str | None = None,
    ) -> CapabilityCatalog:
        """Compose a catalog for one run.

        `requested_access` is what the client asked for; the preset narrows
        it. Resolving it here (rather than in each tool) means every capability
        — plugin tools, MCP tools, the shell — sees the same decision.
        """
        access_mode = narrow(
            agent.access if agent is not None else None,
            requested_access,
        )
        skills = tuple(await _discover_skills())
        declared = _mcp_declarations(settings.active_workspace)
        sources = tuple(
            MCPSource(
                name=item.name,
                transport=item.transport,
                enabled=item.enabled,
                connected=item.connected,
                tools=item.tools,
                server_id=item.server_id,
                workspace=item.workspace,
            )
            for item in declared
        )
        return cls(
            settings=settings,
            agent=agent,
            skills=skills,
            mcp=sources,
            access_mode=access_mode,
            session_id=session_id,
        )

    def allowed_mcp(self) -> list[MCPSource]:
        if self.access_mode != "full" or self.delegated:
            return []
        settings = self.settings
        globally_enabled = set(settings.enabled_mcp or [])
        out: list[MCPSource] = []
        for source in self.mcp:
            if not source.enabled:
                continue
            # Historic names authorize global servers only, never a project override.
            if (
                globally_enabled
                and source.server_id not in globally_enabled
                and (source.workspace is not None or source.name not in globally_enabled)
            ):
                continue
            out.append(source)
        return out

    def pending_mcp(self) -> dict[str, asyncio.Task[None]]:
        if self.agent and self.agent.tools == []:
            return {}
        return MCP.pending({source.server_id for source in self.allowed_mcp()})

    def _mcp_names(self, taken: set[str]):
        """Resolve collisions without changing Core's wrapper for the remote name."""
        counts = Counter(
            name for source in self.mcp if not source.workspace for name in source.tools
        )
        used = set(taken) | set(counts)
        for source in self.mcp:
            for original in source.tools:
                name = original
                if source.workspace or counts[name] > 1 or name in taken:
                    prefix = f"ws_{source.server_id[:8]}_" if source.workspace else ""
                    base = re.sub(r"[^a-zA-Z0-9_-]", "_", f"mcp_{prefix}{source.name}_{original}")[
                        :60
                    ]
                    name = base
                    i = 1
                    while name in used:
                        i += 1
                        name = f"{base}_{i}"
                    used.add(name)
                yield source, original, name

    def build_tools(self) -> MultiToolsManager:
        if self._tools is not None:
            return self._tools

        manager = MultiToolsManager()
        context = ToolBuildContext(
            settings=self.settings,
            agent=self.agent,
            skills=self.skills,
            mcp=self.mcp,
            access_mode=self.access_mode,
            session_id=self.session_id,
        )
        for source in PLUGINS.snapshot.tool_sources:
            if self.delegated and (
                source.name != "files"
                or getattr(source.build, "__module__", "") != "app.plugins.files"
            ):
                continue
            # Do not invoke third-party factories in a restricted run, even if
            # they registered under a built-in source name.
            if self.access_mode != "full" and getattr(source.build, "__module__", "") not in {
                "app.plugins.builtin",
                "app.plugins.files",
                "app.plugins.todos",
                "app.plugins.shell",
                "app.plugins.subagents",
            }:
                continue
            try:
                produced = source.build(context)
            except Exception as exc:
                logger.opt(exception=exc).error(
                    f"Tool source '{source.name}' failed; continuing without it"
                )
                continue
            for tool in produced:
                name = tool.data.function.name
                if self.delegated and (not self.agent or not self.agent.tool_allowed(name)):
                    continue
                if not tool_allowed_for_mode(name, self.access_mode, source.name):
                    continue
                # Switched off globally; the filter lives on the copy being built.
                if tool_disabled(self.settings, name):
                    continue
                if not manager.has_tool(name):
                    manager.register_tool(
                        _bind_run_context(tool, self.settings, self.session_id, self.access_mode)
                    )

        allowed = self.allowed_mcp()
        for source, original, name in self._mcp_names(set(manager.get_tools())):
            if source not in allowed or not source.connected:
                continue
            key = source.server_id or source.name
            entry = MCP.get(key)
            owner = MCP.manager_for(key)
            if (
                owner is None
                or entry is None
                or entry.workspace != source.workspace
                or entry.name != source.name
                or entry.transport != source.transport
                or original not in entry.tools
                or tool_disabled(self.settings, name)
                or tool_disabled(self.settings, original)
            ):
                continue
            tool = owner.tools_manager.get_tool(original)
            if tool is not None:
                wrapped = tool.model_copy(deep=True)
                wrapped.data.function.name = name
                manager.register_tool(wrapped)
                self._mcp_owners[name] = (key, owner)

        if self.agent is not None:
            for name in manager.get_tools():
                if not self.agent.tool_allowed(name):
                    manager.disable_tool(name)

        self._tools = manager
        return manager

    def build_mcp_view(self, tools: MultiToolsManager | None = None) -> MultiClientManager:
        manager = MultiClientManager(tools_manager=tools or self.build_tools())
        if self.access_mode != "full":
            return manager
        for name, (server, owner) in self._mcp_owners.items():
            if not manager.tools_manager.has_tool(name):
                continue
            if MCP.manager_for(server) is not owner:
                continue
            entry = MCP.get(server)
            client = owner.get_client_by_name(entry.name) if owner and entry else None
            if client is None:
                continue
            if manager.get_client_by_name(client.name) is None:
                manager.register_only(client=client)
                manager.script_to_clients[client.name] = client
            manager.name_to_clients[name] = client
        return manager

    def tool_catalog(self) -> list[dict[str, Any]]:
        """Every tool any source can produce, tagged with its source.

        Unfiltered on purpose: the editor needs the full name list to write
        glob patterns against. :meth:`allowed_tools` is the effective set,
        `enabled` says whether the global switch keeps it, and
        `preset_allowed` says whether the active preset's whitelist does.
        """
        context = ToolBuildContext(
            settings=self.settings,
            agent=self.agent,
            skills=self.skills,
            mcp=self.mcp,
            access_mode=self.access_mode,
            session_id=self.session_id,
        )
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        for source in PLUGINS.snapshot.tool_sources:
            try:
                produced = source.build(context)
            except Exception:
                continue
            for tool in produced:
                schema = tool.data.function
                if schema.name in seen:
                    continue
                seen.add(schema.name)
                out.append(self._describe_tool(schema.name, schema.description, source.name))
        for source, original, name in self._mcp_names(seen):
            item = self._describe_tool(name, "", f"mcp:{source.name}")
            if tool_disabled(self.settings, original):
                item["enabled"] = False
            out.append(item)
        out.sort(key=lambda item: item["name"])
        return out

    def _describe_tool(self, name: str, description: str, source: str) -> dict[str, Any]:
        agent = self.agent
        return {
            "name": name,
            "description": description,
            "source": source,
            # Switched off for every conversation (`settings.disabled_tools`).
            "enabled": not tool_disabled(self.settings, name),
            # The active preset's `tools` whitelist does not admit it.
            "preset_allowed": agent.tool_allowed(name) if agent is not None else True,
            "preset_pinned": bool(agent is not None and agent.tools is not None),
            # The current access mode alone would refuse it.
            "mode_allowed": tool_allowed_for_mode(name, self.access_mode, source),
        }

    def tool_tree(self) -> dict[str, Any]:
        """The tool pool grouped by where each tool comes from.

        One group per plugin tool source plus one per MCP server, because those
        are the only two things a tool can come from and the user asked to see
        which. Counts describe the effective pool, not the catalog.
        """
        catalog = self.tool_catalog()
        plugins = _source_plugin_map()
        by_name = {item["name"]: item for item in catalog}
        groups: list[dict[str, Any]] = []
        claimed: set[str] = set()

        for source in PLUGINS.snapshot.tool_sources:
            members = [
                item
                for item in catalog
                if item["source"] == source.name and item["name"] not in claimed
            ]
            if not members:
                continue
            claimed.update(item["name"] for item in members)
            plugin = plugins.get(source.name)
            label = _SOURCE_LABELS.get(source.name) or (
                plugin.name if plugin is not None else source.name
            )
            groups.append(
                {
                    "id": f"plugin:{source.name}",
                    "kind": "plugin",
                    "label": label,
                    "detail": (plugin.description if plugin is not None else source.description),
                    "plugin": plugin.name if plugin is not None else None,
                    "connected": True,
                    "tools": members,
                }
            )

        # MCP servers last: they are remote and may be offline.
        enabled_mcp = {source.name for source in self.allowed_mcp()}
        for source in self.mcp:
            members = [
                item
                for item in by_name.values()
                if item["source"] == f"mcp:{source.name}" and item["name"] not in claimed
            ]
            if not members:
                continue
            claimed.update(item["name"] for item in members)
            groups.append(
                {
                    "id": f"mcp:{source.name}",
                    "kind": "mcp",
                    "label": source.name,
                    "detail": source.transport,
                    "plugin": None,
                    "connected": source.connected and source.name in enabled_mcp,
                    "tools": members,
                }
            )

        for group in groups:
            group["tools"].sort(key=lambda item: item["name"])
            group["count"] = len(group["tools"])
            group["enabled_count"] = sum(1 for item in group["tools"] if item["enabled"])

        total = len(catalog)
        enabled = sum(1 for item in catalog if item["enabled"] and item["mode_allowed"])
        return {
            "groups": groups,
            "total": total,
            "enabled": enabled,
            "disabled": [item["name"] for item in catalog if not item["enabled"]],
            "disabled_patterns": disabled_tools(self.settings),
            "access_mode": self.access_mode,
            "agent": self.agent.name if self.agent is not None else None,
            "preset_pinned": bool(self.agent is not None and self.agent.tools is not None),
        }

    def tool_count(self) -> int:
        return len(self.build_tools().get_tools())

    def allowed_tools(self) -> list[str]:
        """Tool names the active preset actually keeps enabled."""
        manager = self.build_tools()
        return sorted(manager.get_tools())

    def effective_workflow(self) -> WorkflowSpec:
        """The workflow this run will execute: preset first, else the global one."""
        agent_workflow = self.agent.workflow if self.agent is not None else None
        return WORKFLOWS.require(agent_workflow or self.settings.active_workflow)

    def to_public(self) -> dict[str, Any]:
        workflow = self.effective_workflow()
        return {
            "tools": self.tool_catalog(),
            "allowed_tools": self.allowed_tools(),
            "mcp": [source.to_public() for source in self.mcp],
            "allowed_mcp": [source.name for source in self.allowed_mcp()],
            "access_mode": self.access_mode,
            "access_modes": list(ACCESS_MODES),
            "declared_access": self.agent.access if self.agent is not None else None,
            "workflow": workflow.name,
            "workflow_mode": workflow.mode,
            "workflow_mode_label": workflow.mode_label,
            "workflow_pinned": bool(self.agent is not None and self.agent.workflow is not None),
            "workflows": [spec.to_public() for spec in WORKFLOWS.list()],
            "plugins": [info.to_public() for info in PLUGINS.snapshot.plugins],
        }


async def _discover_skills() -> list[SkillInfo]:
    return await asyncio.to_thread(discover_skills_sync)


def _mcp_declarations(workspace: str | None) -> list[MCPDeclaration]:
    collected: dict[str, MCPDeclaration] = {}
    try:
        root = str(tool_workspace(workspace))
    except ValueError:
        root = None
    for provider in PLUGINS.snapshot.mcp_providers:
        try:
            for item in provider.discover():
                if item.workspace is None:
                    collected.setdefault(item.name, item)
                elif item.workspace == root:
                    # A disabled project override also masks its global namesake.
                    collected[item.name] = item
        except Exception as exc:
            logger.opt(exception=exc).error(
                f"MCP provider '{provider.name}' failed to report servers"
            )
    return list(collected.values())


def matches(name: str, patterns: list[str] | None) -> bool:
    if patterns is None:
        return True
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in patterns)


def disabled_tools(settings: AppSettings) -> list[str]:
    return list(settings.disabled_tools or [])


def tool_disabled(settings: AppSettings, name: str) -> bool:
    """Is this tool switched off for every conversation?

    Globs are accepted (`mcp_*`) because the catalog is derived from plugins
    and an MCP server can hand back dozens of tools with a common prefix.
    """
    return any(fnmatch.fnmatchcase(name, pattern) for pattern in disabled_tools(settings))


# Human labels for the tool sources that ship with the app.
_SOURCE_LABELS = {
    "core": "内置",
    "skills": "技能",
    "memory": "会话记忆",
    "files": "文件",
    "todos": "待办",
    "pwsh": "PowerShell",
    "unix": "Unix 终端",
    "subagents": "子代理",
}


def _source_plugin_map() -> dict[str, PluginInfo]:
    """tool source name -> the plugin that declared it (if any)."""
    out: dict[str, PluginInfo] = {}
    for plugin in PLUGINS.snapshot.plugins:
        for tool_source in plugin.tools:
            out.setdefault(tool_source, plugin)
    return out


async def catalog_for(
    settings: AppSettings,
    agent: AgentPreset | None = None,
    requested_access: str | None = None,
    session_id: str | None = None,
) -> CapabilityCatalog:
    return await CapabilityCatalog.collect(
        settings, agent, requested_access=requested_access, session_id=session_id
    )


__all__ = [
    "CapabilityCatalog",
    "MCPSource",
    "ToolBuildContext",
    "catalog_for",
    "disabled_tools",
    "matches",
    "tool_disabled",
]
