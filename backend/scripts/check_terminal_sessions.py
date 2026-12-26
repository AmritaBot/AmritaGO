"""Exercise the real shell processes, terminal switching and teardown."""

from __future__ import annotations

import asyncio
import os
import tempfile
from contextlib import suppress
from pathlib import Path

from app.tools.shell import ShellManager, ShellUnavailable, executable


async def check(root: Path, flavour: str, mode: str) -> None:
    manager = ShellManager()
    sub = root / "sub dir"
    opts = {"flavour": flavour, "access_mode": mode, "workspace": root, "init_commands": "n=0"}
    try:
        first = await manager.get("unix", root, session_id="A", **opts)
        await first.start()
        assert first.active and first.alive
        setup = await first.run("export VALUE=中文; fn(){ echo test; }; cd 'sub dir'; echo $$")
        assert setup.exit_code == 0 and setup.cwd == str(sub), setup
        result = await first.run('echo $$; echo "$VALUE"; fn; pwd; false')
        assert result.output == f"{setup.output}中文\ntest\n{sub}\n" and result.exit_code == 1, (
            result
        )
        commands = await asyncio.gather(*(first.run("n=$((n+1)); printf %s $n") for _ in range(4)))
        assert [r.output for r in commands] == ["1", "2", "3", "4"]
        assert (await first.run("pwd", cwd=root)).output.strip() == str(root)
        other = await manager.get("unix", root, session_id="B", **opts)
        assert not await manager.reset_id(first.id, "B")
        assert (await other.run('echo "${VALUE-unset}"')).output == "unset\n"
        second = await manager.get("unix", root, name="tests", session_id="A", **opts)
        assert not second.active
        assert not await manager.select(second.id, "B", mode, root)
        assert not await manager.select(second.id, "A", "readonly", root)
        assert not await manager.select(second.id, "A", mode, sub)
        assert await manager.select(second.id, "A", mode, root)
        assert await manager.get("unix", root, session_id="A", **opts) is second
        assert (await second.run('echo "${VALUE-unset}"')).output == "unset\n"
        assert len(manager.describe("A")) == 2
        assert await manager.reset_id(second.id, "A")
        assert not second.alive and first.active
        if mode == "workspace":
            full = await manager.get("unix", root, session_id="A", access_mode="full")
            assert full.id != first.id and full.active
            first.max_output_bytes = 1024
            result = await first.run("printf '%200000s' x")
            assert result.truncated and len(result.output) < 1100 and not result.spilled
        timeout = await first.run("printf partial; sleep 10", timeout=0.15)
        assert timeout.timed_out and timeout.output == "partial" and not first.alive, timeout
        assert (await first.run('echo "${VALUE-unset}"')).output == "unset\n"
        task = asyncio.create_task(first.run("sleep 10"))
        await asyncio.sleep(0.1)
        assert first.running
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        assert not first.alive
        await first.start()
        task = asyncio.create_task(first.run("sleep 10"))
        await asyncio.sleep(0.1)
        await asyncio.wait_for(manager.close_session("A"), 3)
        assert (await task).error and not first.alive
        assert other.alive and manager.describe("A") == []
        for denied in ("readonly", "invalid"):
            try:
                await manager.get("unix", root, access_mode=denied)
            except ShellUnavailable:
                pass
            else:
                raise AssertionError(denied)
    finally:
        await manager.shutdown()
    assert not other.alive
    print(f"{mode} {flavour}: terminal state, isolation, switching and cancellation OK")


async def check_pwsh(root: Path, mode: str) -> None:
    manager = ShellManager()
    try:
        session = await manager.get("pwsh", root, session_id="A", access_mode=mode)
        first = await session.run(
            "$tag='中文'; $env:AMRITA_TEST='ok'; function Hello { $tag };\n"
            "Set-Location 'sub dir'; $PID"
        )
        assert first.exit_code == 0 and first.cwd == str(root / "sub dir"), first
        result = await session.run("$PID; Hello; $env:AMRITA_TEST; $PWD.Path")
        assert result.output.splitlines() == [first.output.strip(), "中文", "ok", first.cwd], result
        error = await session.run("Write-Error 'test error'")
        assert (
            error.exit_code == 1 and "test error" in error.output and "CLIXML" not in error.output
        ), error
        assert (await session.run("try { throw 'test' } catch { 'handled' }")).exit_code == 0
        assert (await session.run("/bin/sh -c 'exit 7'")).exit_code == 7
        if mode == "workspace":
            check = await session.run("[Environment]::UserName; Test-Path /etc/shadow")
            assert check.output.splitlines() == ["sandbox", "False"], check
        other = await manager.get("pwsh", root, session_id="B", access_mode=mode)
        assert (await other.run("Test-Path Env:AMRITA_TEST")).output.strip() == "False"
        assert (await session.run("Start-Sleep 10", timeout=0.2)).timed_out
        assert (await session.run("Test-Path Env:AMRITA_TEST")).output.strip() == "False"
    finally:
        await manager.shutdown()
    print(f"{mode} pwsh: state, isolation, errors and restart OK")


def main() -> None:
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        (root / "sub dir").mkdir()
        if os.name == "posix" and executable("pwsh"):
            asyncio.run(check_pwsh(root, "full"))
            if os.access("/usr/bin/bwrap", os.X_OK):
                asyncio.run(check_pwsh(root, "workspace"))
        for flavour in ("bash", "zsh"):
            if executable("unix", flavour) and os.name == "posix":
                asyncio.run(check(root, flavour, "full"))
                if os.access("/usr/bin/bwrap", os.X_OK):
                    asyncio.run(check(root, flavour, "workspace"))


if __name__ == "__main__":
    main()
