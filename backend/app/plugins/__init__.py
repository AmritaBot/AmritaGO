"""Plugin runtime with generator-based lifecycles.

A plugin is a callable that receives a :class:`PluginContext`, declares tools,
MCP servers, workflows and event handlers, then yields once to mark the end of
setup; code after the `yield` runs on unload. Registration only records the
plugin — each activation collects declarations into a fresh immutable
:class:`PluginSnapshot`.

Event handlers are AmritaSense matchers, so they share the priority ordering
and dependency injection used everywhere else; see :mod:`app.runtime.events`.
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import inspect
import os
import sys
from collections.abc import Awaitable, Callable, Generator, Mapping
from dataclasses import dataclass, field, replace
from pathlib import Path
from types import MappingProxyType
from typing import Any

from amrita_core.tools.models import ToolData
from amrita_sense.logging import debug_log, logger
from pydantic import BaseModel

from app.core.config import PATHS
from app.runtime import events
from app.runtime.commands import BUILTIN_COMMANDS, COMMANDS, CommandSpec
from app.runtime.workflows import BUILTIN_WORKFLOWS, WORKFLOWS, WorkflowSpec

HookHandler = Callable[..., Awaitable[Any] | Any]
BuildTools = Callable[[Any], list[ToolData]]


class PluginError(RuntimeError):
    """Base class for plugin lifecycle failures."""


class PluginRegistrationError(PluginError):
    """Raised when two plugins declare the same workflow."""


@dataclass(frozen=True)
class ToolSource:
    """Lazy factory for a group of tools.

    `build` receives a capability context owned by the runtime layer. A
    provider never receives the global tool manager, so it cannot mutate it.
    """

    name: str
    description: str
    build: BuildTools


@dataclass(frozen=True)
class MCPDeclaration:
    """What one MCP server currently offers, without exposing its client."""

    name: str
    transport: str
    enabled: bool
    connected: bool
    tools: tuple[str, ...]
    server_id: str = ""
    workspace: str | None = None


@dataclass(frozen=True)
class MCPProvider:
    name: str
    description: str
    discover: Callable[[], list[MCPDeclaration]]


@dataclass(frozen=True)
class PluginInfo:
    name: str
    description: str
    module: str
    tools: tuple[str, ...] = ()
    workflows: tuple[str, ...] = ()
    commands: tuple[str, ...] = ()
    mcp: tuple[str, ...] = ()
    hooks: tuple[str, ...] = ()
    # Name of the Pydantic model the plugin declared, if any.
    config_name: str | None = None

    def to_public(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "module": self.module,
            "tools": list(self.tools),
            "workflows": list(self.workflows),
            "commands": list(self.commands),
            "mcp": list(self.mcp),
            "hooks": list(self.hooks),
            "has_config": self.config_name is not None,
            "config_name": self.config_name,
        }


@dataclass(frozen=True)
class PluginSnapshot:
    plugins: tuple[PluginInfo, ...] = ()
    tool_sources: tuple[ToolSource, ...] = ()
    mcp_providers: tuple[MCPProvider, ...] = ()
    workflows: Mapping[str, WorkflowSpec] = field(default_factory=lambda: MappingProxyType({}))
    commands: Mapping[str, CommandSpec] = field(default_factory=lambda: MappingProxyType({}))
    # Map event names to handler counts for the UI.
    hooks: Mapping[str, int] = field(default_factory=lambda: MappingProxyType({}))
    # plugin name -> the model its settings validate against.
    configs: Mapping[str, type[BaseModel]] = field(default_factory=lambda: MappingProxyType({}))

    def signature(self) -> tuple[Any, ...]:
        hooks = tuple(sorted(self.hooks.items()))
        return (
            tuple((p.name, p.tools, p.workflows, p.mcp) for p in self.plugins),
            tuple((t.name, t.description) for t in self.tool_sources),
            tuple((m.name, m.description) for m in self.mcp_providers),
            tuple(
                (spec.name, spec.source)
                for spec in sorted(self.workflows.values(), key=lambda item: item.name)
            ),
            tuple(sorted((name, spec.source) for name, spec in self.commands.items())),
            hooks,
            tuple(sorted(self.configs)),
        )

    def to_public(self) -> dict[str, Any]:
        return {
            "plugins": [info.to_public() for info in self.plugins],
            "tools": [
                {"name": source.name, "description": source.description}
                for source in self.tool_sources
            ],
            "mcp": [
                {"name": provider.name, "description": provider.description}
                for provider in self.mcp_providers
            ],
            "workflows": [
                spec.to_public()
                for spec in sorted(self.workflows.values(), key=lambda item: item.name)
            ],
            "commands": [
                spec.to_public()
                for spec in sorted(self.commands.values(), key=lambda item: item.name)
            ],
            "hooks": sorted(self.hooks),
        }


EMPTY_SNAPSHOT = PluginSnapshot()

# Plugins the app depends on, so the UI cannot switch them off.
PROTECTED_PLUGINS: frozenset[str] = frozenset({"core-tools", "files", "todos"})


@dataclass
class _PluginSpec:
    plugin: Callable[..., Any]
    name: str
    description: str
    module: str


class _Activation:
    """Declarations gathered during one load pass."""

    def __init__(self) -> None:
        self.tool_sources: list[ToolSource] = []
        self.mcp_providers: list[MCPProvider] = []
        self.workflows: dict[str, WorkflowSpec] = {}
        self.commands: dict[str, CommandSpec] = {}
        self.hooks: dict[str, int] = {}
        self.configs: dict[str, type[BaseModel]] = {}
        self.infos: list[PluginInfo] = []
        self._current: list[str] = []
        self._tools: list[str] = []
        self._workflows: list[str] = []
        self._commands: list[str] = []
        self._mcp: list[str] = []
        self._hooks: list[str] = []
        self._config: str | None = None

    def begin(self, spec: _PluginSpec) -> None:
        self._current = [spec.name, spec.description, spec.module]
        self._tools = []
        self._workflows = []
        self._commands = []
        self._mcp = []
        self._hooks = []
        self._config = None

    def add_tool(self, source: ToolSource) -> None:
        self.tool_sources.append(source)
        self._tools.append(source.name)

    def add_mcp(self, provider: MCPProvider) -> None:
        self.mcp_providers.append(provider)
        self._mcp.append(provider.name)

    def add_workflow(self, spec: WorkflowSpec) -> None:
        if spec.name in BUILTIN_WORKFLOWS or spec.name in self.workflows:
            raise PluginRegistrationError(f"workflow '{spec.name}' is already registered")
        self.workflows[spec.name] = spec
        self._workflows.append(spec.name)

    def add_command(self, spec: CommandSpec) -> None:
        """Register a slash command, owned by the plugin declaring it.

        The source is stamped here rather than trusted from the caller: a
        command that appears in `/help` under the wrong plugin is worse than
        no attribution at all.
        """
        if not self._current:
            raise PluginError("a command must be declared from inside a plugin")
        if spec.name in BUILTIN_COMMANDS or spec.name in self.commands:
            raise PluginRegistrationError(f"command '/{spec.name}' is already registered")
        self.commands[spec.name] = replace(spec, source=self._current[0])
        self._commands.append(spec.name)

    def add_hook(self, event: str) -> None:
        """Count a handler for `event`.

        The handler was already registered with AmritaSense by
        :meth:`PluginContext.on`; the snapshot only needs to know the event is
        in use, so `/api/agents` can report it.
        """
        self.hooks[event] = self.hooks.get(event, 0) + 1
        self._hooks.append(event)

    def set_config(self, name: str, model: type[BaseModel]) -> None:
        """Register a config model under the current plugin's name."""
        if not self._current:
            raise PluginError("a config must be declared from inside a plugin")
        if name in self.configs:
            raise PluginRegistrationError(f"config for '{name}' is already registered")
        self.configs[name] = model
        self._config = name

    def end(self) -> None:
        if not self._current:
            return
        name, description, module = self._current
        self.infos.append(
            PluginInfo(
                name=name,
                description=description,
                module=module,
                tools=tuple(self._tools),
                workflows=tuple(self._workflows),
                commands=tuple(self._commands),
                mcp=tuple(self._mcp),
                hooks=tuple(sorted(set(self._hooks))),
                config_name=self._config,
            )
        )
        self._current = []

    def snapshot(self) -> PluginSnapshot:
        return PluginSnapshot(
            plugins=tuple(self.infos),
            tool_sources=tuple(self.tool_sources),
            mcp_providers=tuple(self.mcp_providers),
            workflows=MappingProxyType(dict(self.workflows)),
            commands=MappingProxyType(dict(self.commands)),
            hooks=MappingProxyType(dict(self.hooks)),
            configs=MappingProxyType(dict(self.configs)),
        )


class _Handle:
    async def close(self) -> None:
        return None


class _NullHandle(_Handle):
    pass


class _GeneratorHandle(_Handle):
    def __init__(self, generator: Generator[Any, Any, Any]) -> None:
        self._generator = generator

    async def close(self) -> None:
        try:
            next(self._generator)
        except StopIteration:
            return
        else:
            logger.warning("Plugin yielded more than once; closing the generator")
            self._generator.close()


class _AsyncGeneratorHandle(_Handle):
    def __init__(self, generator: Any) -> None:
        self._generator = generator

    async def close(self) -> None:
        try:
            await self._generator.__anext__()
        except StopAsyncIteration:
            return
        else:
            logger.warning("Plugin yielded more than once; closing the generator")
            await self._generator.aclose()


class _ContextManagerHandle(_Handle):
    def __init__(self, manager: Any) -> None:
        self._manager = manager

    async def close(self) -> None:
        await self._manager.__aexit__(None, None, None)


class _SyncContextManagerHandle(_Handle):
    def __init__(self, manager: Any) -> None:
        self._manager = manager

    async def close(self) -> None:
        self._manager.__exit__(None, None, None)


class PluginContext:
    """Handle passed to a plugin during activation."""

    def __init__(
        self,
        runtime: PluginRuntime,
        activation: _Activation | None = None,
        plugin: _PluginSpec | None = None,
    ) -> None:
        self._runtime = runtime
        self._activation = activation
        self._plugin = plugin

    def apply(
        self,
        plugin: Callable[..., Any],
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> None:
        """Register a plugin. This never executes it."""
        self._runtime.register(plugin, name=name, description=description)
        if self._activation is not None:
            debug_log(
                f"plugin '{self._plugin.name if self._plugin else '?'}' registered "
                f"another plugin; it becomes active after the next reload"
            )

    def _require_activation(self) -> _Activation:
        if self._activation is None:
            raise PluginError("declarations are only valid during plugin activation")
        return self._activation

    def tool(self, source: ToolSource) -> None:
        self._require_activation().add_tool(source)

    def mcp(self, provider: MCPProvider) -> None:
        self._require_activation().add_mcp(provider)

    def workflow(self, spec: WorkflowSpec) -> None:
        self._require_activation().add_workflow(spec)

    def command(self, spec: CommandSpec) -> None:
        """Declare a slash command; it is registered for this activation only."""
        self._require_activation().add_command(spec)

    def on(
        self,
        event: str,
        handler: HookHandler | None = None,
        *,
        priority: int = 10,
        block: bool = False,
    ) -> Callable[[HookHandler], HookHandler] | None:
        """Subscribe to a runtime event.

        The handler becomes an AmritaSense matcher: `priority` runs lower
        numbers first, and `block` stops the handlers after this one. Blocking
        is off by default because several plugins may watch the same event, and
        a bus where the first listener silences the rest is a trap.

        Usable as `ctx.on("run_end", handler)` or as a decorator. Handlers are
        removed from AmritaSense when the plugin unloads, so a disabled plugin
        leaves nothing behind.
        """
        activation = self._require_activation()

        def register(func: HookHandler) -> HookHandler:
            self._runtime.subscribe(event, func, priority=priority, block=block)
            activation.add_hook(event)
            return func

        if handler is None:
            return register
        register(handler)
        return None

    def config(self, model: type[BaseModel]) -> None:
        """Declare this plugin's settings model.

        Declaring is all a plugin does; the runtime owns where the values live
        and the UI derives its form from the model. A plugin reads them back
        with :func:`load_config`, never from the filesystem.
        """
        activation = self._require_activation()
        if self._plugin is None:
            raise PluginError("a config must be declared from inside a plugin")
        activation.set_config(self._plugin.name, model)


class PluginRuntime:
    def __init__(self) -> None:
        self._specs: dict[str, _PluginSpec] = {}
        self._snapshot: PluginSnapshot = EMPTY_SNAPSHOT
        self._handles: list[_Handle] = []
        # Matchers created during the current activation, in load order.
        self._subscriptions: list[events.Subscription] = []
        self._activation: _Activation | None = None
        self._lock = asyncio.Lock()
        self.debug = False
        # Names skipped during activation; kept apart so they stay listable.
        self.disabled: set[str] = set()

    @property
    def snapshot(self) -> PluginSnapshot:
        return self._snapshot

    @property
    def context(self) -> PluginContext:
        return PluginContext(self)

    def register(
        self,
        plugin: Callable[..., Any],
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> str:
        if not callable(plugin):
            raise PluginError("plugin must be callable")
        resolved = (
            name or getattr(plugin, "__qualname__", None) or getattr(plugin, "__name__", "plugin")
        )
        module = getattr(plugin, "__module__", "") or ""
        doc = inspect.getdoc(plugin) or ""
        resolved_description = (
            description if description is not None else (doc.splitlines()[0] if doc else "")
        )
        spec = _PluginSpec(
            plugin=plugin,
            name=resolved,
            description=resolved_description,
            module=module,
        )
        previous = self._specs.get(resolved)
        # Warn only when a different module claims an existing plugin name.
        if previous is not None and previous.module != spec.module:
            logger.warning(
                f"Plugin '{resolved}' is being replaced by {module or 'an external module'}"
            )
        self._specs[resolved] = spec
        return resolved

    def apply(
        self,
        plugin: Callable[..., Any],
        *,
        name: str | None = None,
        description: str | None = None,
    ) -> str:
        return self.register(plugin, name=name, description=description)

    def registered(self) -> list[PluginInfo]:
        return [
            PluginInfo(name=spec.name, description=spec.description, module=spec.module)
            for spec in self._specs.values()
        ]

    def subscribe(
        self,
        event: str,
        handler: HookHandler,
        *,
        priority: int = 10,
        block: bool = False,
    ) -> events.Subscription:
        """Register a handler for the current activation.

        Tracked here rather than on the snapshot because the matcher lives in a
        process-global registry that has to be cleaned up explicitly.
        """
        subscription = events.subscribe(event, handler, priority=priority, block=block)
        self._subscriptions.append(subscription)
        return subscription

    async def _start(self, spec: _PluginSpec) -> _Handle:
        assert self._activation is not None
        self._activation.begin(spec)
        context = PluginContext(self, self._activation, spec)
        awaitable = spec.plugin(context)
        result: Any = await awaitable if inspect.isawaitable(awaitable) else awaitable

        if inspect.isasyncgen(result):
            handle: _Handle = _AsyncGeneratorHandle(result)
            try:
                await result.__anext__()
            except StopAsyncIteration:
                self._activation.end()
                return _NullHandle()
        elif inspect.isgenerator(result):
            handle = _GeneratorHandle(result)
            try:
                next(result)
            except StopIteration:
                self._activation.end()
                return _NullHandle()
        elif hasattr(result, "__aenter__") and hasattr(result, "__aexit__"):
            handle = _ContextManagerHandle(result)
            await result.__aenter__()
        elif hasattr(result, "__enter__") and hasattr(result, "__exit__"):
            handle = _SyncContextManagerHandle(result)
            result.__enter__()
        else:
            handle = _NullHandle()

        self._activation.end()
        return handle

    async def _load(self) -> PluginSnapshot:
        self._activation = _Activation()
        self._handles = []
        for spec in list(self._specs.values()):
            if spec.name in self.disabled and spec.name not in PROTECTED_PLUGINS:
                logger.info(f"Plugin '{spec.name}' is disabled; not loading it")
                continue
            try:
                handle = await self._start(spec)
            except Exception as exc:
                logger.opt(exception=exc).error(f"Plugin '{spec.name}' failed to load; skipping it")
                if self._activation is not None:
                    self._activation.end()
                continue
            self._handles.append(handle)
        return self._activation.snapshot()

    async def _unload(self) -> None:
        handles, self._handles = self._handles, []
        for handle in reversed(handles):
            try:
                await handle.close()
            except Exception as exc:
                logger.opt(exception=exc).error("Plugin teardown failed")
        # Remove handlers after teardown so plugin cleanup can still use them.
        subscriptions, self._subscriptions = self._subscriptions, []
        for subscription in subscriptions:
            try:
                subscription.close()
            except Exception as exc:
                logger.opt(exception=exc).error(
                    f"Failed to remove the '{subscription.event}' handler"
                )
        self._activation = None

    async def activate(self) -> PluginSnapshot:
        """Load every registered plugin and publish one immutable snapshot."""
        async with self._lock:
            await self.deactivate()
            snapshot = await self._load()
            if self.debug or debug_enabled():
                first = snapshot.signature()
                await self._unload()
                second_snapshot = await self._load()
                second = second_snapshot.signature()
                if first != second:
                    logger.error(
                        "Plugin reload produced a different snapshot; "
                        f"first={first} second={second}"
                    )
                else:
                    logger.info(
                        "Developer mode: plugin load/unload/load produced an identical snapshot"
                    )
                snapshot = second_snapshot
            self._snapshot = snapshot
            WORKFLOWS.install_extra(snapshot.workflows)
            COMMANDS.install_extra(snapshot.commands)
            return snapshot

    async def deactivate(self) -> None:
        await self._unload()
        self._snapshot = EMPTY_SNAPSHOT
        WORKFLOWS.install_extra({})
        # Commands disappear with their plugin: the snapshot is the registry.
        COMMANDS.install_extra({})

    async def reload(self) -> PluginSnapshot:
        return await self.activate()


PLUGINS = PluginRuntime()


async def load_config(plugin: str, model: type[BaseModel]) -> BaseModel:
    """Read a plugin's persisted settings as a validated model instance.

    Kept out of :class:`PluginContext` on purpose: the UI's save path must be
    able to read the same values without an activation in progress.
    """
    from app.plugins.config import CONFIGS

    return await CONFIGS.load_model(plugin, model)


def debug_enabled() -> bool:
    raw = (os.environ.get("AMRITA_GO_DEBUG") or "").strip().lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    try:
        from amrita_sense.logging import debug

        return bool(debug)
    except Exception:
        return False


def _bundled(spec: _PluginSpec) -> bool:
    """Built-ins live in `app.plugins.*`; external modules are file-loaded."""
    return spec.module.startswith("app.")


async def sync_plugin_states(settings: Any) -> Any:
    """Make `settings.enabled_plugins` authoritative, then persist a change.

    `None` means "no allow-list yet": a fresh install enables only bundled
    plugins, an existing settings file keeps whatever is currently registered.
    Afterwards anything absent from the list stays off, so plugins added later
    default to disabled. Legacy `disabled_plugins` is migrated once.
    """
    from app.core.settings import save_settings

    specs = list(PLUGINS._specs.values())
    names = [spec.name for spec in specs]
    known = set(names)
    changed = False

    if settings.enabled_plugins is None:
        if settings.disabled_plugins or PATHS.settings.is_file():
            # Migrate legacy settings while preserving registered plugins.
            enabled = [name for name in names if name not in set(settings.disabled_plugins)]
        else:
            # Enable bundled plugins by default on fresh installs.
            enabled = [spec.name for spec in specs if _bundled(spec)]
        settings.enabled_plugins = enabled
        changed = True

    enabled_set = set(settings.enabled_plugins or [])
    # A protected plugin cannot be switched off; keep a hand-edited file valid.
    forced = {name for name in known if name in PROTECTED_PLUGINS}
    missing = forced - enabled_set
    if missing:
        enabled_set |= missing
        settings.enabled_plugins = sorted(enabled_set)
        changed = True

    if settings.disabled_plugins:
        settings.disabled_plugins = []
        changed = True

    PLUGINS.disabled = {name for name in known if name not in enabled_set}

    if changed:
        await save_settings(settings)
    return settings


def load_external_plugins(runtime: PluginRuntime, directory: Path | None = None) -> int:
    """Import `~/.amrita/plugins/*.py` and register their `plugin` hook.

    Separate from activation: importing is a one-time filesystem action, while
    activation can be repeated without re-running module top-level code.
    """
    root = directory or PATHS.plugins
    root.mkdir(parents=True, exist_ok=True)
    loaded = 0
    for path in sorted(root.glob("*.py")):
        if path.name.startswith("_"):
            continue
        module_name = f"amrita_go_plugin_{path.stem}"
        try:
            # Recreate file-loaded modules because reload requires an import spec.
            module_spec = importlib.util.spec_from_file_location(module_name, path)
            if module_spec is None or module_spec.loader is None:
                raise ImportError("cannot build an import spec")
            module = importlib.util.module_from_spec(module_spec)
            sys.modules[module_name] = module
            module_spec.loader.exec_module(module)
        except Exception as exc:
            logger.opt(exception=exc).error(f"Failed to import plugin {path}")
            continue

        entry = getattr(module, "plugin", None) or getattr(module, "setup", None)
        if not callable(entry):
            logger.warning(f"Plugin {path} has no `plugin(ctx)` function; skipping")
            continue
        runtime.register(
            entry,
            name=getattr(module, "NAME", path.stem),
            description=getattr(module, "DESCRIPTION", "") or (inspect.getdoc(entry) or ""),
        )
        loaded += 1
    return loaded


__all__ = [
    "EMPTY_SNAPSHOT",
    "PLUGINS",
    "PROTECTED_PLUGINS",
    "MCPDeclaration",
    "MCPProvider",
    "PluginContext",
    "PluginError",
    "PluginInfo",
    "PluginRegistrationError",
    "PluginRuntime",
    "PluginSnapshot",
    "ToolSource",
    "debug_enabled",
    "load_config",
    "load_external_plugins",
    "sync_plugin_states",
]
