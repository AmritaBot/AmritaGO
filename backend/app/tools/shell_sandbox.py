"""Process boundary for the entire workspace shell, including its descendants.

Only the chosen project is a writable host mount. The shell has its own /tmp,
home, process tree and network namespace. Shell syntax, approval rules and
command classification are deliberately not part of this boundary.
"""

from __future__ import annotations

import os
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

from app.core.config import PATHS

# Never resolve the isolation helper through the user's or project's PATH.
_BWRAP = Path("/usr/bin/bwrap")
_RUNTIME = (
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/lib64",
    "/usr/local/bin",
    "/usr/local/lib",
    "/usr/share",
    "/usr/include",
    "/etc/alternatives",
    "/etc/ld.so.cache",
    "/opt/microsoft/powershell",
)


@contextmanager
def sandbox_identity(argv: list[str], mode: str, kind: str):
    """Give .NET a synthetic passwd entry, never the host account database."""
    if mode != "workspace" or kind != "pwsh":
        yield {}
        return
    with tempfile.TemporaryFile() as identity:
        fd = identity.fileno()
        entry = f"sandbox:x:{os.getuid()}:{os.getgid()}::/tmp/amrita-private/home:/bin/sh\n"
        identity.write(entry.encode())
        identity.seek(0)
        index = argv.index("--bind")
        argv[index:index] = ["--ro-bind-data", str(fd), "/etc/passwd"]
        yield {"pass_fds": (fd,)}


def sandbox_command(
    argv: list[str], cwd: Path, workspace: Path, mode: str, env: dict[str, str]
) -> tuple[list[str], dict[str, str]]:
    """Build the actual launch command. Never retry a failed launch unsandboxed."""
    if mode == "full":
        return argv, env
    if mode != "workspace":
        raise ValueError("只读或未知权限下不允许启动 Shell")
    if sys.platform != "linux" or not _BWRAP.is_file() or not os.access(_BWRAP, os.X_OK):
        raise RuntimeError("工作区终端需要 Linux 和 Bubblewrap（/usr/bin/bwrap），未启动 Shell")

    root = workspace.resolve(strict=True)
    start = cwd.resolve(strict=True)
    if not start.is_dir() or not start.is_relative_to(root):
        raise ValueError("终端目录必须位于工作区内")
    data = PATHS.data.resolve()
    home = Path.home().resolve()
    if (
        root in {Path("/"), Path("/tmp"), Path("/var"), Path("/home"), Path("/opt"), Path("/srv")}
        or root.is_relative_to("/tmp/amrita-private")
        or root.is_relative_to("/opt/microsoft/powershell")
        or Path("/opt/microsoft/powershell").is_relative_to(root)
        or home.is_relative_to(root)
        or data.is_relative_to(root)
        or root.is_relative_to(data)
        or root.parts[1] in {"dev", "proc", "sys", "run", "usr", "etc", "boot"}
    ):
        raise ValueError("工作区范围过大，或与系统目录、AmritaGO 数据目录重叠")

    args = [
        str(_BWRAP),
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp/amrita-private",
        "--dir",
        "/tmp/amrita-private/home",
    ]
    for path in _RUNTIME:
        if Path(path).exists():
            args.extend(["--ro-bind", path, path])
    args.extend(
        [
            "--bind",
            str(root),
            str(root),
            "--remount-ro",
            "/",
            "--chdir",
            str(start),
            "--",
            *argv,
        ]
    )
    # Also scrub bwrap's own environment: no inherited loader hooks, startup
    # scripts, provider credentials, SSH agents, or proxy settings.
    return args, {
        "HOME": "/tmp/amrita-private/home",
        "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "LANG": "C.UTF-8",
        "TERM": "xterm-256color",
        "TMPDIR": "/tmp/amrita-private",
    }
