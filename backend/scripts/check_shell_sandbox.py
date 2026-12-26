"""Exercise workspace shell isolation with real child processes and temporary files."""

from __future__ import annotations

import os
import socket
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

from app.tools.shell_sandbox import sandbox_command


def check(root: Path) -> None:
    project = root / "work tree"
    cwd = project / "src"
    cwd.mkdir(parents=True)
    private = root / "private"
    private.write_text("unchanged")
    (cwd / "external").symlink_to(private)
    (cwd / "outside").symlink_to(root, target_is_directory=True)
    env = {**os.environ, "CHECK_SECRET": "host-only"}
    command = ["/bin/bash", "--noprofile", "--norc"]
    assert sandbox_command(command, cwd, project, "full", env) == (command, env)
    for mode in ("readonly", "", "unknown"):
        try:
            sandbox_command(command, cwd, project, mode, env)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Unexpectedly allowed {mode!r}")
    with patch("app.tools.shell_sandbox._BWRAP", root / "missing"):
        try:
            sandbox_command(command, cwd, project, "workspace", env)
        except RuntimeError:
            pass
        else:
            raise AssertionError("Missing isolation helper did not prevent launch")

    for start, workspace in ((cwd / "outside", project), (root, project), (cwd, Path("/"))):
        try:
            sandbox_command(command, start, workspace, "workspace", env)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Unexpectedly allowed cwd {start} / workspace {workspace}")

    argv, cleaned = sandbox_command(command, cwd, project, "workspace", env)
    assert "CHECK_SECRET" not in cleaned
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        script = f"""set -eu
test -z "${{CHECK_SECRET-}}"
test ! -e external
test ! -e /etc/shadow
test ! -e /proc/{os.getpid()}/environ
if (echo denied > external) 2>/dev/null; then exit 41; fi
cd ..
printf 'ok' > inside
python3 - <<'PY'
from pathlib import Path
import socket
try:
    Path('../private').write_text('unexpected')
except OSError:
    pass
else:
    raise AssertionError('wrote outside workspace')
with socket.socket() as s:
    s.settimeout(1)
    assert s.connect_ex(('127.0.0.1', {port})) != 0
PY
"""
        subprocess.run(
            argv,
            cwd=cwd,
            env=cleaned,
            input=script,
            text=True,
            timeout=10,
            check=True,
            start_new_session=True,
        )
    assert private.read_text() == "unchanged"
    assert (project / "inside").read_text() == "ok"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="amrita-sandbox-") as base:
        check(Path(base))
    print("shell sandbox ok")
