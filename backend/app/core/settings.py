"""App settings (``settings.json``) plus the legacy preset migration."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any, Literal

from amrita_core.types import ModelPreset
from amrita_sense.logging import logger
from pydantic import BaseModel, Field

from app.core.config import PATHS
from app.core.storage import read_json, read_json_sync, write_json


class AppSettings(BaseModel):
    """User-facing knobs persisted in ``data/settings.json``."""

    active_model: str | None = None
    """``provider_id::model_id``; the run-time preset is built from it."""
    active_agent: str | None = None
    """Agent preset name (``agents/<name>.md``). ``None`` -> built-in standard."""
    active_workflow: str | None = None
    """Registered workflow to run when the active agent does not pin one."""
    active_workspace: str | None = None
    """Workspace the UI is currently pointed at; ``None`` -> the project root."""
    enabled_skills: list[str] | None = None
    # faskill: how a skill's scripts are run and how the catalogue is cached.
    skill_script_timeout: int = 30
    skill_cache_size: int = 100
    skill_plugin_manifest: str = ".claude-plugin/plugin.json"
    """``None`` -> every discovered skill is enabled. ``[]`` -> none."""
    enabled_mcp: list[str] = Field(default_factory=list)
    """MCP server names (keys of ``mcp.json``) that should be connected."""
    disabled_tools: list[str] = Field(default_factory=list)
    """Tool name globs removed from every run's pool; a filter on the per-run copy."""
    enabled_plugins: list[str] | None = None
    """Authoritative plugin enable list.

    ``None`` means "not initialized yet": bundled plugins start enabled, later
    arrivals start disabled.
    """
    disabled_plugins: list[str] = Field(default_factory=list)
    """Legacy inverted form, migrated into ``enabled_plugins`` at startup."""
    debug: bool = False
    """Developer mode: reload plugins to prove they are side-effect free."""
    tool_limit_policy: Literal["graceful", "ask"] = "graceful"
    """Budget policy: ``graceful`` winds down, ``ask`` parks and offers extend / graceful / abort."""
    tool_limit_extension: int = Field(default=5, ge=1)
    """LLM requests appended to the same turn on each "继续迭代" answer."""
    tool_limit_refusal_rounds: int = Field(default=5, ge=1)
    """Wind-down LLM requests after the budget is spent, applied to ``agent_tool_refusal_rounds``."""
    tool_limit_timeout: float = Field(default=300.0, ge=1)
    """How long the parked run waits for an answer before winding down."""
    tool_timeout: float = Field(default=600.0, ge=-1)
    """Wall-clock limit for one tool call, in seconds.

    ``-1`` (or ``0``) disables it: the call runs until it returns, fails, or the
    user cancels it. This is the outer bound: a tool that enforces a shorter
    limit of its own (the shell plugin's ``timeout`` argument) still returns
    first. Time spent parked on a confirmation prompt does **not** count — the
    clock is restarted when the user answers, because approval has no deadline.
    """
    context_message_limit: int = Field(default=200, ge=-1)
    """How many messages the model context may hold, counted, not tokenized.

    Applied to AmritaCore's ``llm.memory_length_limit`` on each run's config
    copy, so the history is measured against this number before every request:
    ``compact`` folds the oldest prefix once the history reaches it, ``slide``
    trims down to it. ``-1`` (or ``0``) removes the ceiling and leaves only the
    token trigger, which needs the provider to report usage — a gateway that
    reports none then never manages history at all.
    """
    legacy_presets_imported: bool = False
    """``presets/*.json`` imported once; set to ``false`` to re-run the import."""
    request_retry_enabled: bool = True
    """Retry a model request that failed on the provider's side.

    Without this, a single 503 or timeout ended the turn: AmritaCore's gateway
    tries the *next preset*, and this app registers exactly one, so the first
    failure was final. See :mod:`app.runtime.agent_retry` for what counts as
    retryable (auth errors and context overflow never are).
    """
    request_retry_max: int = Field(default=2, ge=0)
    """Retries per turn after the first failure; ``0`` is the same as disabled.

    A retry resumes from the crashed model request with the tool rounds the turn
    already completed still in its context, so nothing already executed runs a
    second time.
    """
    updated_at: float = Field(default_factory=time.time)
    """Last write time, refreshed by ``save_settings``."""


_DEFAULT = AppSettings()


async def load_settings() -> AppSettings:
    raw = await read_json(PATHS.settings)
    return AppSettings.model_validate(raw) if raw else _DEFAULT.model_copy()


def load_settings_sync() -> AppSettings:
    raw = read_json_sync(PATHS.settings)
    return AppSettings.model_validate(raw) if raw else _DEFAULT.model_copy()


async def save_settings(settings: AppSettings) -> AppSettings:
    settings.updated_at = time.time()
    await write_json(PATHS.settings, settings.model_dump())
    return settings


# Legacy preset files


def preset_path(name: str) -> Path:
    """Resolve a legacy preset file.

    Presets were replaced by providers, but a ``~/.amrita/presets/*.json`` left
    behind by an older install is still readable: refusing to start because a
    stale file exists would be hostile, and quietly deleting it would lose a
    key. :func:`migrate_legacy_presets` imports them once.
    """
    safe = "".join(ch for ch in name if ch.isalnum() or ch in "-_ ")
    if not safe.strip():
        raise ValueError("invalid preset name")
    return PATHS.presets / f"{safe}.json"


def list_presets_sync() -> list[ModelPreset]:
    PATHS.ensure()
    presets: list[ModelPreset] = []
    for path in sorted(PATHS.presets.glob("*.json")):
        try:
            presets.append(ModelPreset.load(path))
        except (ValueError, OSError) as exc:
            # One malformed preset must not hide every other preset.
            logger.warning(f"Skipping unreadable preset {path}: {exc}")
    return presets


async def list_presets() -> list[ModelPreset]:
    return await asyncio.to_thread(list_presets_sync)


def get_preset_sync(name: str) -> ModelPreset | None:
    for preset in list_presets_sync():
        if preset.name == name:
            return preset
    return None


async def get_preset(name: str) -> ModelPreset | None:
    return await asyncio.to_thread(get_preset_sync, name)


def preset_public(preset: ModelPreset) -> dict[str, Any]:
    """Serialize a legacy preset, masking its key."""
    data = preset.model_dump(mode="json")
    key = data.get("api_key") or ""
    data["api_key"] = f"{key[:4]}…{key[-4:]}" if len(key) > 12 else ("***" if key else "")
    data["has_api_key"] = bool(key)
    return data


def _provider_id_for(base_url: str, name: str) -> str:
    from app.core.providers import new_provider_id

    return new_provider_id(name or base_url)


async def migrate_legacy_presets() -> int:
    """Import ``presets/*.json`` into the provider store, once.

    Presets grouped by ``(base_url, protocol)`` become a single provider with
    one model each — that is the shape the user actually had. The legacy files
    are left alone: a failed migration must remain re-runnable, and the files
    themselves are the only remaining copy of a key if this ever goes wrong.

    "Once" is enforced by :attr:`AppSettings.legacy_presets_imported`, and that
    matters more than it looks: this used to run on every startup, so deleting a
    provider in the UI resurrected it (keyless) after a restart, and the app
    looked like it kept bootstrapping a provider the user had already removed.
    A migration that can silently undo a deletion is not a migration.
    """
    from app.core.providers import (
        PROVIDERS,
        Credentials,
        ModelEntry,
        Provider,
        preset_key,
    )

    settings = await load_settings()
    if settings.legacy_presets_imported:
        return 0

    presets = await list_presets()
    if not presets:
        # Nothing on disk: do not burn the flag, so a later preset is still offered.
        return 0

    # Mark before doing the work: "offered", not "succeeded".
    settings.legacy_presets_imported = True
    await save_settings(settings)

    existing = {provider.id: provider for provider in await PROVIDERS.list()}
    imported = 0
    for preset in presets:
        base = (preset.base_url or "").rstrip("/")
        if not base or not preset.model:
            continue
        match = next(
            (
                provider
                for provider in existing.values()
                if provider.base_url.rstrip("/") == base
                and provider.protocol == (preset.protocol or "openai")
            ),
            None,
        )
        if match is None:
            match = Provider(
                id=_provider_id_for(base, preset.name),
                name=preset.name or base,
                base_url=base,
                protocol=preset.protocol or "openai",
                max_context=preset.max_context,
                max_output=preset.max_output or 28000,
            )
            existing[match.id] = match
            await PROVIDERS.save(match)
        if match.model_entry(preset.model) is None:
            match.models.append(
                ModelEntry(
                    id=preset.model,
                    max_context=preset.max_context,
                    max_output=preset.max_output or 28000,
                    multimodal=bool(preset.config.multimodal),
                    temperature=preset.config.temperature,
                    top_p=preset.config.top_p,
                    thinking=preset.thinking_config is not None,
                )
            )
            await PROVIDERS.save(match)
        if preset.api_key and not match.has_api_key:
            await PROVIDERS.save(match, Credentials(api_key=preset.api_key))
        imported += 1

    if settings.active_model is None and presets:
        first = presets[0]
        base = (first.base_url or "").rstrip("/")
        provider = next(
            (item for item in existing.values() if item.base_url.rstrip("/") == base),
            None,
        )
        if provider is not None:
            settings.active_model = preset_key(provider.id, first.model)
            await save_settings(settings)

    logger.info(f"Imported {imported} legacy preset(s) into providers")
    return imported
