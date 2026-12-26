"""Check the same terminal through the API, tool catalog and real shell plugin."""

import asyncio
import os
import tempfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import cast
from unittest.mock import Mock

from amrita_core.tools.models import ToolContext
from httpx import ASGITransport, AsyncClient


async def check(root: Path) -> None:
    from app.capabilities import catalog_for
    from app.capabilities.permissions import command_allowed_for_mode, tool_allowed_for_mode
    from app.core.settings import load_settings
    from app.main import app
    from app.tools.shell import SHELLS

    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1") as client,
    ):
        sid = (await client.post("/api/sessions", json={"title": "terminal"})).json()["id"]
        url = f"/api/sessions/{sid}"
        (await client.post(url + "/config", json={"workspace": str(root)})).raise_for_status()
        settings = await load_settings()
        settings.active_workspace = str(root)
        for mode in ("readonly", "workspace", "full"):
            catalog = await catalog_for(settings, requested_access=mode, session_id=sid)
            tools = catalog.allowed_tools()
            assert "file_read" in tools
            assert ("file_write" in tools) == (mode != "readonly")
            assert ("unix_run" in tools) == (mode != "readonly")
        assert command_allowed_for_mode("echo hello", "readonly")
        assert not tool_allowed_for_mode("read_external", "readonly", "mcp:test")
        shell_url = url + "/shells"
        params = {"shell": "unix", "access": "readonly"}
        assert (await client.post(shell_url, json=params)).status_code == 403
        params["access"] = "workspace"
        result = await client.post(shell_url, json=params)
        result.raise_for_status()
        terminal = SHELLS.by_id(result.json()["id"], sid)
        assert terminal and terminal.active
        prefix = f"{shell_url}/{terminal.id}"
        local = {"Origin": "http://127.0.0.1"}
        command = {"access": "workspace", "command": "export MANUAL=42"}
        assert (await client.post(prefix + "/preview", json=command)).status_code == 403
        assert (
            await client.post(prefix + "/preview", json=command, headers={"Origin": "http://other"})
        ).status_code == 403
        for denied in ("readonly", "full"):
            assert (
                await client.post(
                    prefix + "/preview", json={**command, "access": denied}, headers=local
                )
            ).status_code == 403
        pre = await client.post(prefix + "/preview", json=command, headers=local)
        assert not terminal.runs
        approval = {"access": "workspace", "token": pre.raise_for_status().json()["token"]}
        (await client.post(prefix + "/execute", json=approval, headers=local)).raise_for_status()
        assert (
            await client.post(prefix + "/execute", json=approval, headers=local)
        ).status_code == 409
        assert terminal.runs[-1]["source"] == "user"
        await terminal.run("export VALUE=12345")
        catalog = await catalog_for(settings, requested_access="workspace", session_id=sid)
        tool = catalog.build_tools().get_tool("unix_run")
        assert tool is not None and tool.custom_run
        invoke = cast(Callable[[ToolContext], Awaitable[object]], tool.func)
        output = await invoke(ToolContext(data={"command": "echo $VALUE $MANUAL"}, ctx=Mock()))
        assert isinstance(output, str), output
        assert "12345 42" in output and terminal.runs[-1]["source"] == "agent", output
        assert not (await client.get(shell_url + "?access=full")).json()["sessions"]
        (await client.post(url + "/archive")).raise_for_status()
        assert not terminal.alive and not SHELLS.sessions(sid)
        print("Terminal access, state sharing and archive cleanup OK")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data, tempfile.TemporaryDirectory() as workspace:
        os.environ["AMRITA_GO_DATA"] = data
        asyncio.run(check(Path(workspace)))
