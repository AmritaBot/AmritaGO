"""Exercise the 1.8 config editor against partial and legacy snapshots."""

import asyncio
import tempfile
from pathlib import Path
from unittest.mock import patch

from amrita_core import get_config

from app.core import core_config as config
from app.core.config import Paths
from app.core.storage import read_json, write_json


async def check() -> None:
    path = config.PATHS.core_config
    old = {
        "builtin": {"react_config": {"reflection_depth": 3}, "agent_thought_mode": "chat"},
        "llm": {"memory_length_limit": 123, "max_tokens": 789},
        "function_config": {"agent_tool_refusal_rounds": 6},
    }
    await write_json(path, old)
    await config.apply_on_startup()
    assert await read_json(path) == old
    assert get_config().function_config.agent_tool_call_limit == 100
    assert get_config().llm.compaction_trigger_ratio == 0.8
    assert get_config().llm.slide_target_ratio == 0.5
    assert get_config().llm.compaction_max_tokens == 4096
    assert get_config().llm.max_tokens == 789
    cookie = get_config().cookie.cookie
    loaded = await config.read_config()
    values = loaded["values"]
    assert all(values[key] == value for key, value in config.APP_DEFAULTS.items())
    assert set(values) == {field["path"] for field in loaded["fields"]}
    assert loaded["removed"] == [{"path": "builtin.react_config.reflection_depth", "value": 3}]
    assert values["response.collect_metrics"] is True
    assert "response.collect_metrics" in loaded["missing"]
    for key in (
        "builtin.react_config.reflection_depth",
        "response.include_raw_response",
        "llm.memory_length_limit",
        "function_config.agent_tool_refusal_rounds",
    ):
        assert key not in values
        try:
            await config.save_config({key: 1}, loaded["hash"])
        except config.ConfigRejected:
            pass
        else:
            raise AssertionError(f"unexpectedly accepted {key}")
    changed = await config.save_config({"response.collect_metrics": False}, loaded["hash"])
    assert not get_config().response.collect_metrics
    assert await read_json(path) == {**old, "response": {"collect_metrics": False}}
    assert changed["hash"] == (await config.read_config())["hash"]
    try:
        await config.save_config(values, loaded["hash"])
    except config.ConfigRejected as exc:
        assert exc.current_hash == changed["hash"]
    else:
        raise AssertionError("stale save accepted")
    assert not (await config.prune_unknown())["removed"]
    assert get_config().cookie.cookie == cookie
    assert "cookie" not in await read_json(path)
    assert "function_config.agent_tool_call_limit" in (await config.read_config())["missing"]
    await config.apply_on_startup()
    assert not get_config().response.collect_metrics
    assert get_config().llm.memory_length_limit == 123
    assert get_config().function_config.agent_tool_refusal_rounds == 6
    for ratios in ({"slide_target_ratio": 0.85}, {"compaction_trigger_ratio": 0.4}):
        snapshot = {"llm": ratios, "function_config": {"agent_tool_call_limit": 50}}
        await write_json(path, snapshot)
        await config.apply_on_startup()
        assert get_config().function_config.agent_tool_call_limit == 50
        llm = get_config().llm
        assert llm.slide_target_ratio < llm.compaction_trigger_ratio
        assert all(getattr(llm, key) == value for key, value in ratios.items())
        values = (await config.prune_unknown())["values"]
        assert values["llm.compaction_trigger_ratio"] == llm.compaction_trigger_ratio
        assert values["llm.slide_target_ratio"] == llm.slide_target_ratio
        assert await read_json(path) == snapshot
    print("Core defaults, metrics, legacy settings, explicit pruning and stale saves OK")


if __name__ == "__main__":
    with (
        tempfile.TemporaryDirectory() as data,
        patch.object(config, "PATHS", Paths(data=Path(data))),
    ):
        asyncio.run(check())
