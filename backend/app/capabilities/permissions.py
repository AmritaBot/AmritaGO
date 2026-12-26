"""Access modes: a coarse, user-visible statement of what an agent may do.

`readonly` / `workspace` / `full`. A preset declares an upper bound and
the client requests one per message; the effective mode is the intersection,
so a preset can narrow a request but never widen it.
"""

from __future__ import annotations

from typing import Literal

AccessMode = Literal["readonly", "workspace", "full"]

# Ordered from least to most permissive. Order matters: intersecting uses it.
ACCESS_MODES: tuple[str, ...] = ("readonly", "workspace", "full")

LABELS: dict[str, str] = {
    "readonly": "仅可查看",
    "workspace": "工作区内修改",
    "full": "完全权限",
}

SHELL_TOOL_PREFIXES = ("pwsh_", "unix_", "bash_", "shell_", "powershell_")

# Names supplied by an external plugin or MCP server are not evidence of safety.
# Memory and todos are application-owned session records, not project files.
_READERS = {
    "core": {"processing_message"},
    "files": {"file_read", "file_list", "file_search"},
    "memory": {"memory_read", "memory_list", "memory_write", "memory_delete"},
    "todos": {"todo_write", "todo_update"},
    "subagents": {"spawn_agent", "list_agents", "send_message", "wait_agent", "close_agent"},
}
_WORKSPACE = {
    "files": {"file_write"},
    "unix": {"unix_run", "unix_status"},
    "pwsh": {"pwsh_run", "pwsh_status"},
}


def normalize(mode: str | None) -> str:
    if mode is None:
        return "workspace"
    return mode if mode in ACCESS_MODES else "readonly"


def narrow(declared: list[str] | None, requested: str | None) -> str:
    """The effective mode: what the preset allows, capped by what was asked."""
    want = normalize(requested)
    if declared is None:
        return want
    allowed = [mode for mode in ACCESS_MODES if mode in declared]
    if not allowed:
        return "readonly"
    # `readonly` is a subset of every other mode, so narrowing always succeeds.
    if want == "readonly":
        return want
    cap = allowed[-1]
    return want if ACCESS_MODES.index(want) <= ACCESS_MODES.index(cap) else cap


def is_shell_tool(tool_name: str) -> bool:
    """Whether a tool runs an arbitrary command line."""
    return tool_name.lower().startswith(SHELL_TOOL_PREFIXES)


def tool_allowed_for_mode(tool_name: str, mode: str, source: str | None = None) -> bool:
    """Only vetted built-in tools may run without full access."""
    if mode == "full":
        return True
    if mode not in {"readonly", "workspace"}:
        return False
    # Skill invocation reads a text template, not the separate script executor.
    if source == "skills":
        return not is_shell_tool(tool_name)
    for group in [_READERS, _WORKSPACE] if mode == "workspace" else [_READERS]:
        if source is None:
            if any(tool_name in names for names in group.values()):
                return True
        elif tool_name in group.get(source, set()):
            return True
    return False


def command_allowed_for_mode(command: str, mode: str) -> str | None:
    """No shell syntax is intrinsically read-only. Workspace runs require OS isolation."""
    if mode not in {"workspace", "full"}:
        return "read-only or unknown access mode refuses shell execution"
    return None


__all__ = [
    "ACCESS_MODES",
    "LABELS",
    "SHELL_TOOL_PREFIXES",
    "AccessMode",
    "command_allowed_for_mode",
    "is_shell_tool",
    "narrow",
    "normalize",
    "tool_allowed_for_mode",
]
