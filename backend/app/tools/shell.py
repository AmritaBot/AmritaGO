"""Local shell execution for the agent.

Each logical terminal owns one interpreter until explicitly closed, interrupted
or timed out. A per-command random marker delimits its output; no command,
working directory or environment is passed through a shared host script.
"""

from __future__ import annotations

import asyncio
import base64
import codecs
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from app.core.config import PATHS
from app.core.paths_translate import bash_style_for, shell_path
from app.tools.shell_sandbox import sandbox_command, sandbox_identity

# A session family, not an executable: `unix` covers bash and zsh.
ShellKind = Literal["pwsh", "unix"]
# The program inside a family; `wsl` is bash in the Linux namespace, with its own paths.
ShellFlavour = Literal["bash", "zsh", "pwsh", "wsl"]

# Preference order when a unix session pins none; `wsl` is absent on purpose.
UNIX_FLAVOURS: tuple[ShellFlavour, ...] = ("bash", "zsh")

# Every flavour a user may pick explicitly.
ALL_FLAVOURS: tuple[ShellFlavour, ...] = ("bash", "zsh", "wsl", "pwsh")


# Default output cap handed back to the model.
DEFAULT_MAX_OUTPUT_BYTES = 192 * 1024
# Default wall-clock limit for one command.
DEFAULT_TIMEOUT = 60.0
# Hard ceiling a caller cannot exceed.
MAX_TIMEOUT = 600.0

_OSC_PREFIX = "]"


class ShellUnavailable(RuntimeError):
    """Raised when the requested shell executable is not installed."""


def _terminate(proc: asyncio.subprocess.Process) -> None:
    """Kill the shell *and* everything it started.

    The shell runs in its own session, so one `killpg` reaches the command's
    children too. Killing only bash would leave a long-running `journalctl`
    alive with a closed output pipe — invisible, unkillable from the UI, and
    still burning CPU after the user cancelled the call.
    """
    if proc.returncode is not None:
        return
    try:
        if os.name == "nt":
            proc.kill()
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        # Fall back to killing the child when its process group is unavailable.
        try:
            proc.kill()
        except ProcessLookupError:
            pass


def _is_wsl_launcher(path: str | None) -> bool:
    """True for `wsl.exe` and the legacy `System32\\bash.exe` shim."""
    if not path:
        return False
    candidate = Path(path)
    name = candidate.name.lower()
    if name == "wsl.exe":
        return True
    return name == "bash.exe" and candidate.parent.name.lower() == "system32"


def _wsl_executable() -> str | None:
    """`wsl.exe`, or the legacy `System32\\bash.exe` shim as a fallback."""
    if os.name != "nt":
        return None
    wsl = shutil.which("wsl")
    if wsl:
        return wsl
    bash = shutil.which("bash")
    return bash if _is_wsl_launcher(bash) else None


@lru_cache(maxsize=1)
def wsl_distros() -> tuple[str, ...]:
    """Installed WSL distributions, or `()` when WSL is unusable.

    `wsl.exe -l -q` writes UTF-16LE on most builds and UTF-8 when redirected
    on others, so both are accepted.
    """
    exe = _wsl_executable()
    if not exe:
        return ()
    try:
        completed = subprocess.run(
            [exe, "-l", "-q"],
            capture_output=True,
            timeout=10,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return ()
    if completed.returncode != 0:
        return ()
    raw = completed.stdout
    text = (
        raw.decode("utf-16-le", "ignore") if b"\x00" in raw[:32] else raw.decode("utf-8", "replace")
    )
    names = [line.strip().strip("\x00\ufeff") for line in text.splitlines()]
    return tuple(name for name in names if name)


def wsl_available() -> bool:
    """Whether an installed distro can actually run commands."""
    return bool(wsl_distros())


def executable(kind: ShellKind, flavour: str | None = None) -> str | None:
    """Resolve the program for a family, honouring an explicit flavour."""
    if kind == "pwsh":
        return shutil.which("pwsh") or shutil.which("powershell")
    if flavour == "wsl":
        return _wsl_executable()
    if flavour in UNIX_FLAVOURS:
        return shutil.which(flavour)
    for candidate in UNIX_FLAVOURS:
        found = shutil.which(candidate)
        # `System32\\bash.exe` is WSL, not a native bash; auto picks WSL below.
        if found and not _is_wsl_launcher(found):
            return found
    if wsl_available():
        return _wsl_executable()
    return None


def available_flavours() -> list[str]:
    """Every flavour this machine can actually run, for the settings UI."""
    out: list[str] = []
    if os.name == "nt" and (shutil.which("pwsh") or shutil.which("powershell")):
        out.append("pwsh")
    for candidate in UNIX_FLAVOURS:
        found = shutil.which(candidate)
        if found and not _is_wsl_launcher(found):
            out.append(candidate)
    if wsl_available():
        out.append("wsl")
    return out


def detect_flavour(kind: ShellKind) -> ShellFlavour:
    """The concrete program a family session will spawn."""
    if kind == "pwsh":
        return "pwsh"
    for candidate in UNIX_FLAVOURS:
        found = shutil.which(candidate)
        if found and not _is_wsl_launcher(found):
            return candidate
    if wsl_available():
        return "wsl"
    return "bash"


def available_shells() -> list[ShellKind]:
    # `unix` is available when any POSIX bash can run, WSL included.
    return [kind for kind in ("pwsh", "unix") if executable(kind)]


def detect_kind() -> ShellKind:
    """Prefer unix on POSIX and pwsh on Windows."""
    if os.name == "nt":
        return "pwsh" if executable("pwsh") else "unix"
    return "unix" if executable("unix") else "pwsh"


@dataclass
class ShellResult:
    shell: ShellKind
    command: str
    output: str
    exit_code: int | None
    cwd: str
    elapsed_ms: int
    truncated: bool = False
    spilled: str | None = None
    timed_out: bool = False
    error: str | None = None

    def as_text(self) -> str:
        header = [
            f"shell: {self.shell}",
            f"cwd: {self.cwd}",
            f"exit_code: {self.exit_code if self.exit_code is not None else 'unknown'}",
        ]
        if self.timed_out:
            header.append("timed_out: true")
        if self.error:
            header.append(f"error: {self.error}")
        if self.spilled:
            header.append(f"full_output: {self.spilled}")
        if self.truncated:
            header.append("truncated: true (head and tail kept)")
        body = self.output.rstrip("\n")
        return "\n".join(header) + ("\n\n" + body if body else "")


def state_dir() -> Path:
    path = PATHS.data / "shell"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _sh_quote(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


def _ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


# Names that mean UTF-8, normalised so "UTF8" behaves like "utf-8".
_UTF8_ALIASES = frozenset({"utf-8", "utf8", "utf_8", "utf-8-sig", "utf_8_sig"})


def is_utf8(encoding: str) -> bool:
    return encoding.strip().lower().replace(" ", "-") in _UTF8_ALIASES


def _uri_to_cwd(value: str, kind: ShellKind) -> str | None:
    """Turn the payload of an OSC 7 sequence into a directory path."""
    raw = value
    if raw.startswith("file://"):
        raw = raw[len("file://") :]
        # Drop the authority (`localhost`, a hostname, or nothing).
        raw = raw.split("/", 1)[1] if "/" in raw else ""
        raw = "/" + raw
    if not raw:
        return None
    if kind == "pwsh" and re.match(r"^/[A-Za-z]:", raw):
        # `file:///C:/x` becomes a native path: the state file is written that way.
        raw = raw[1:].replace("/", "\\")
    return raw


def strip_marker(
    text: str, nonce: str, kind: ShellKind = "unix"
) -> tuple[str, int | None, str | None]:
    """Remove our OSC markers, returning the text, exit code and final cwd."""
    esc = "\x1b"
    pieces: list[str] = []
    exit_code: int | None = None
    cwd: str | None = None
    index = 0
    while True:
        start = text.find(f"{esc}{_OSC_PREFIX}", index)
        if start < 0:
            pieces.append(text[index:])
            break
        pieces.append(text[index:start])
        ends = [pos for pos in (text.find("\x07", start), text.find(f"{esc}\\", start)) if pos >= 0]
        if not ends:
            break
        end = min(ends)
        payload = text[start + len(f"{esc}{_OSC_PREFIX}") : end]
        if payload.startswith("7;"):
            candidate = _uri_to_cwd(payload[2:], kind)
            if candidate:
                cwd = candidate
        elif payload.startswith("633;D;"):
            code, _, marker_nonce = payload[len("633;D;") :].partition(";")
            if marker_nonce == nonce:
                try:
                    exit_code = int(code)
                except ValueError:
                    exit_code = None
        elif payload.startswith("133;"):
            pass
        else:
            # Not ours: keep it so a program's title/hyperlink still works.
            pieces.append(text[start:end])
            pieces.append(text[end])
        index = end + 1
    return "".join(pieces), exit_code, cwd


# Keep the interpreter's stdout drained even when a background job is writing.
# A frame keeps only a bounded preview and, in full mode, a bounded spill copy.
class _Frame:
    def __init__(self, limit: int, spill: bool) -> None:
        self.tag = b"\x1e" + uuid.uuid4().hex.encode() + b";"
        self.limit = max(1, limit)
        self.pending = bytearray()
        self.output = bytearray()
        self.spill = bytearray() if spill else None
        self.truncated = False
        self.done: asyncio.Future[tuple[int | None, str | None]] = (
            asyncio.get_running_loop().create_future()
        )

    def _append(self, data: bytes | bytearray) -> None:
        if self.spill is not None:
            if len(self.spill) + len(data) <= 8 * 1024 * 1024:
                self.spill.extend(data)
            else:
                self.spill = None
        self.output.extend(data)
        if len(self.output) > self.limit:
            self.truncated = True
            head = self.limit // 4
            del self.output[head : len(self.output) - (self.limit - head)]

    def feed(self, chunk: bytes) -> None:
        if self.done.done():
            return
        self.pending.extend(chunk)
        start = self.pending.find(self.tag)
        if start == -1:
            # The tag can straddle two reads.
            count = max(0, len(self.pending) - len(self.tag) + 1)
            self._append(self.pending[:count])
            del self.pending[:count]
            return
        self._append(self.pending[:start])
        del self.pending[:start]
        end = self.pending.find(b"\x1f", len(self.tag))
        if end == -1 and len(self.pending) < 65536:
            return
        code, _, cwd = self.pending[len(self.tag) : end].partition(b";")
        if end == -1 or not code.removeprefix(b"-").isdigit() or len(code) > 12:
            self.done.set_result((None, None))
        else:
            self.done.set_result((int(code), cwd.decode("utf-8", "replace")))
        self.pending.clear()

    def finish(self) -> None:
        if not self.done.done():
            self._append(self.pending)
            self.pending.clear()
            self.done.set_result((None, None))


@dataclass
class ShellSession:
    kind: ShellKind
    cwd: Path
    flavour: str = ""
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES
    executable_path: str = ""
    init_commands: str = ""
    output_encoding: str = "utf-8"
    wsl_distro: str = ""
    session_id: str = ""
    access_mode: str = "workspace"
    workspace: Path | None = None
    name: str = "default"
    active: bool = False
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    started_at: float = field(default_factory=time.time)
    runs: list[dict[str, Any]] = field(default_factory=list)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, init=False, repr=False)
    _proc: asyncio.subprocess.Process | None = field(default=None, init=False, repr=False)
    _reader: asyncio.Task[None] | None = field(default=None, init=False, repr=False)
    _frame: _Frame | None = field(default=None, init=False, repr=False)
    _location: str | None = field(default=None, init=False)
    _closed: bool = field(default=False, init=False)

    def __post_init__(self) -> None:
        self.workspace = (self.workspace or self.cwd).resolve()
        self.cwd = self._checked_cwd(self.cwd)
        try:
            codecs.lookup(self.output_encoding)
        except LookupError as exc:
            raise ShellUnavailable(f"Unknown shell encoding: {self.output_encoding}") from exc

    def _checked_cwd(self, directory: Path) -> Path:
        assert self.workspace is not None
        if self.access_mode not in {"workspace", "full"}:
            raise ShellUnavailable("当前权限不允许使用终端")
        path = directory.resolve()
        if self.access_mode != "full" and not path.is_relative_to(self.workspace):
            raise ShellUnavailable("终端目录必须位于当前工作区内")
        if not path.is_dir():
            raise ShellUnavailable(f"终端目录不存在: {path}")
        return path

    @property
    def alive(self) -> bool:
        return self._proc is not None and self._proc.returncode is None and not self._closed

    @property
    def running(self) -> bool:
        return self._lock.locked()

    def resolved_executable(self) -> str | None:
        """The configured path if it exists, else the shell on `PATH`."""
        configured = self.executable_path.strip().strip('"')
        if not configured:
            return executable(self.kind, self.flavour or None)
        candidate = Path(configured).expanduser()
        if candidate.is_file():
            return str(candidate)
        # A bare name (`bash`, `pwsh`) is a PATH lookup, not a relative file.
        return shutil.which(configured)

    def _record(self, result: ShellResult, source: Literal["agent", "user"]) -> None:
        self.runs.append(
            {
                "source": source,
                "command": result.command[:8192],
                "exit_code": result.exit_code,
                "elapsed_ms": result.elapsed_ms,
                "cwd": result.cwd,
                "timed_out": result.timed_out,
                "at": time.time(),
                "output": result.output[-2000:],
            }
        )
        del self.runs[:-30]

    def report(self) -> dict[str, Any]:
        last = self.runs[-1] if self.runs else None
        return {
            "id": self.id,
            "shell": self.kind,
            "flavour": self.flavour or detect_flavour(self.kind),
            "wsl_distro": self.wsl_distro,
            "path_style": self.path_style,
            "cwd": self.display_cwd(),
            "root": str(self.cwd),
            "executable": self.resolved_executable() or "",
            "executable_configured": bool(self.executable_path.strip()),
            "encoding": self.output_encoding,
            "session_id": self.session_id,
            "name": self.name,
            "workspace": str(self.workspace),
            "access_mode": self.access_mode,
            "active": self.active,
            "running": self.running,
            "alive": self.alive,
            "started_at": self.started_at,
            "runs": len(self.runs),
            "last": last,
            "history": self.runs[-10:],
        }

    @property
    def path_style(self) -> str:
        """`wsl` or `msys`; unused for pwsh."""
        if self.kind != "unix":
            return "native"
        return bash_style_for(self.flavour, self.executable_path)

    def display_cwd(self) -> str:
        return self._location or str(self.cwd)

    @staticmethod
    def _spill(data: bytearray) -> str:
        with tempfile.NamedTemporaryFile(dir=state_dir(), suffix=".log", delete=False) as log:
            log.write(data)
            return log.name

    def _argv(self) -> list[str]:
        exe = self.resolved_executable()
        if not exe:
            raise ShellUnavailable(f"找不到终端程序: {self.executable_path or self.kind}")
        if self.kind == "pwsh":
            # Dot-source each command at the same scope. Read base64 lines so
            # multiline scripts and non-ASCII input survive Windows code pages.
            loop = r"""
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
while ($null -ne ($__amritaLine = [Console]::ReadLine())) {
  $__amritaTag, $__amritaBody = $__amritaLine.Split(';', 2)
  $global:LASTEXITCODE = 0
  try {
    $__amritaCode = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__amritaBody))
    $__amritaRc = 0
    . ([ScriptBlock]::Create($__amritaCode)) 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) { $__amritaRc = 1 }
      $_
    } | Out-Default
    if ($LASTEXITCODE) { $__amritaRc = $LASTEXITCODE }
  } catch { [Console]::Error.WriteLine($_); $__amritaRc = 1 }
  [Console]::Out.Write("$([char]30)$__amritaTag;$__amritaRc;$($PWD.Path)$([char]31)")
  [Console]::Out.Flush()
}
"""
            return [
                exe,
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-OutputFormat",
                "Text",
                "-EncodedCommand",
                base64.b64encode(loop.encode("utf-16-le")).decode(),
            ]
        if Path(exe).name.lower() == "wsl.exe":
            distro = ["-d", self.wsl_distro] if self.wsl_distro else []
            return [exe, *distro, "--exec", "bash", "--noprofile", "--norc", "-s"]
        if self.flavour == "zsh" or Path(exe).stem == "zsh":
            return [exe, "-f", "-s"]
        return [exe, "--noprofile", "--norc", "-s"]

    def _packet(self, frame: _Frame, command: str, cwd: Path | None) -> bytes:
        tag = frame.tag[1:-1].decode()
        if self.kind == "pwsh":
            if cwd:
                command = (
                    f"Set-Location -ErrorAction Stop -LiteralPath {_ps_quote(str(cwd))}\n{command}"
                )
            return tag.encode() + b";" + base64.b64encode(command.encode()) + b"\n"
        # An eval with stdin disconnected prevents `cat`, `read` etc. from
        # consuming the next control packet. No subshell: functions, exports,
        # shell options and cwd remain available on the next invocation.
        body = f"builtin eval -- {_sh_quote(command)} </dev/null"
        if cwd:
            directory = shell_path("bash", cwd, self.path_style)
            body = f"builtin cd -- {_sh_quote(directory)} && {body}"
        return (f'{body}; builtin printf \'\\036{tag};%s;%s\\037\' "$?" "$PWD"\n').encode()

    async def _drain(self, pipe: asyncio.StreamReader) -> None:
        try:
            while chunk := await pipe.read(65536):
                if self._frame:
                    self._frame.feed(chunk)
        finally:
            if self._frame:
                self._frame.finish()

    async def _exchange(
        self, command: str, cwd: Path | None, frame: _Frame
    ) -> tuple[int | None, str | None]:
        proc = self._proc
        assert proc is not None and proc.stdin is not None
        self._frame = frame
        try:
            proc.stdin.write(self._packet(frame, command, cwd))
            await proc.stdin.drain()
            return await asyncio.shield(frame.done)
        except (BrokenPipeError, ConnectionResetError):
            return None, None
        finally:
            self._frame = None
            frame.finish()

    async def _dispose(self) -> None:
        proc, reader = self._proc, self._reader
        self._proc = self._reader = None
        self._location = None
        if proc is None:
            return
        _terminate(proc)
        if proc.stdin:
            proc.stdin.close()
        # Continue draining until EOF even if the shell itself has already
        # exited. A child may hold its stdout open briefly during teardown.
        try:
            await asyncio.wait_for(
                asyncio.gather(proc.wait(), *([reader] if reader else [])), timeout=2
            )
        except asyncio.TimeoutError:
            # A detached grandchild may outlive a full-access terminal.
            # StreamReader lacks a public close method on Python 3.10.
            transport = getattr(proc.stdout, "_transport", None)
            if transport:
                transport.close()

    async def close(self) -> None:
        self._closed = True
        if self._frame:
            self._frame.finish()
        if self._proc:
            _terminate(self._proc)
        async with self._lock:
            await self._dispose()

    async def _start(self, extra_env: dict[str, str] | None = None) -> None:
        if self._closed:
            raise ShellUnavailable("终端已关闭")
        if self.alive:
            return
        await self._dispose()
        assert self.workspace is not None
        env = {**os.environ, **(extra_env or {})}
        try:
            argv, env = sandbox_command(
                self._argv(), self.cwd, self.workspace, self.access_mode, env
            )
            with sandbox_identity(argv, self.access_mode, self.kind) as options:
                self._proc = await asyncio.create_subprocess_exec(
                    *argv,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                    cwd=self.cwd,
                    env=env,
                    start_new_session=os.name != "nt",
                    close_fds=True,
                    pass_fds=options.get("pass_fds", ()),
                )
        except (OSError, RuntimeError, ValueError) as exc:
            raise ShellUnavailable(f"无法启动终端: {exc}") from exc
        assert self._proc.stdout is not None
        self._reader = asyncio.create_task(self._drain(self._proc.stdout))
        self.started_at = time.time()
        try:
            if self._closed:
                raise ShellUnavailable("终端已关闭")
            init = "set -o pipefail" if self.kind == "unix" else "$null"
            if self.init_commands.strip():
                init += "\n" + self.init_commands
            ready = _Frame(4096, False)
            code, self._location = await asyncio.wait_for(self._exchange(init, self.cwd, ready), 15)
            if code is None:
                raise ShellUnavailable(
                    "终端或沙箱启动失败: " + ready.output.decode("utf-8", "replace")
                )
        except BaseException:
            await self._dispose()
            raise

    async def start(self) -> None:
        async with self._lock:
            try:
                await self._start()
            except asyncio.TimeoutError as exc:
                raise ShellUnavailable("终端初始化超时") from exc

    async def run(
        self,
        command: str,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        extra_env: dict[str, str] | None = None,
        cwd: Path | None = None,
        source: Literal["agent", "user"] = "agent",
    ) -> ShellResult:
        if "\x00" in command:
            raise ShellUnavailable("命令不能包含 NUL 字符")
        if cwd is not None:
            cwd = self._checked_cwd(cwd)
        async with self._lock:
            start = time.monotonic()
            frame = _Frame(self.max_output_bytes, self.access_mode == "full")
            timed_out = False
            code = None
            try:
                await self._start(extra_env)
                code, location = await asyncio.wait_for(
                    self._exchange(command, cwd, frame), timeout if timeout > 0 else None
                )
                if code is None:
                    await self._dispose()
                elif location:
                    self._location = location
            except asyncio.TimeoutError:
                timed_out = True
                await self._dispose()
            except asyncio.CancelledError:
                await self._dispose()
                raise
            data = frame.output
            spilled = None
            if frame.truncated:
                head = frame.limit // 4
                data[head:head] = b"\n... [truncated] ...\n"
                if frame.spill is not None:
                    try:
                        spilled = await asyncio.to_thread(self._spill, frame.spill)
                    except OSError:
                        # Losing the optional spill must not turn a completed
                        # command into a failure that the agent might retry.
                        pass
            result = ShellResult(
                shell=self.kind,
                command=command,
                output=data.decode(self.output_encoding, "replace"),
                exit_code=code,
                cwd=self.display_cwd(),
                elapsed_ms=int((time.monotonic() - start) * 1000),
                truncated=frame.truncated,
                spilled=spilled,
                timed_out=timed_out,
                error=f"timed out after {timeout:g}s"
                if timed_out
                else ("终端已退出；下次命令将重新启动" if code is None else None),
            )
            self._record(result, source)
            return result


class ShellManager:
    """Separate active terminal per conversation, root, mode and shell family."""

    def __init__(self) -> None:
        self._sessions: dict[str, ShellSession] = {}
        self._lock = asyncio.Lock()

    def _group(
        self, session_id: str, workspace: Path, mode: str, kind: ShellKind
    ) -> list[ShellSession]:
        return [
            s
            for s in self.sessions()
            if s.session_id == session_id
            and s.workspace == workspace
            and s.access_mode == mode
            and s.kind == kind
        ]

    async def get(
        self,
        kind: ShellKind,
        cwd: Path,
        executable_path: str = "",
        init_commands: str = "",
        flavour: str = "",
        encoding: str = "utf-8",
        wsl_distro: str = "",
        *,
        session_id: str = "",
        access_mode: str = "workspace",
        workspace: Path | None = None,
        name: str | None = None,
    ) -> ShellSession:
        root = (workspace or cwd).resolve()
        if name is not None and (not name.strip() or len(name) > 64 or not name.isprintable()):
            raise ShellUnavailable("终端名称应为 1 至 64 个可打印字符")
        flavour = flavour or detect_flavour(kind)
        async with self._lock:
            group = self._group(session_id, root, access_mode, kind)
            label = name.strip() if name else next((s.name for s in group if s.active), "default")
            existing = next((s for s in group if s.name == label), None)
            if existing and (
                existing.executable_path,
                existing.init_commands,
                existing.flavour,
                existing.output_encoding,
                existing.wsl_distro,
            ) == (executable_path, init_commands, flavour, encoding, wsl_distro.strip()):
                existing._checked_cwd(cwd)
                return existing
            if not existing and (
                len(self._sessions) >= 128 or len(self.sessions(session_id)) >= 16
            ):
                raise ShellUnavailable("终端数量已达上限，请先关闭不用的终端")
            session = ShellSession(
                kind=kind,
                cwd=cwd,
                workspace=root,
                session_id=session_id,
                name=label,
                access_mode=access_mode,
                flavour=flavour,
                executable_path=executable_path,
                init_commands=init_commands,
                output_encoding=encoding,
                wsl_distro=wsl_distro.strip(),
                active=existing.active if existing else not group,
            )
            if existing:
                del self._sessions[existing.id]
                await existing.close()
            self._sessions[session.id] = session
            return session

    def by_id(self, id: str, session_id: str) -> ShellSession | None:
        item = self._sessions.get(id)
        return item if item and item.session_id == session_id else None

    async def select(self, id: str, session_id: str, access_mode: str, workspace: Path) -> bool:
        root = await asyncio.to_thread(workspace.resolve)
        async with self._lock:
            item = self.by_id(id, session_id)
            if not item or item.access_mode != access_mode or item.workspace != root:
                return False
            for sibling in self._group(session_id, root, access_mode, item.kind):
                sibling.active = sibling is item
            return True

    async def reset(
        self,
        kind: ShellKind,
        cwd: Path,
        executable_path: str = "",
        flavour: str = "",
        wsl_distro: str = "",
        *,
        session_id: str = "",
        access_mode: str = "workspace",
    ) -> None:
        root = await asyncio.to_thread(cwd.resolve)
        for session in self._group(session_id, root, access_mode, kind):
            if (
                session.active
                and session.flavour == (flavour or detect_flavour(kind))
                and session.executable_path == executable_path
                and session.wsl_distro == wsl_distro.strip()
            ):
                await self.reset_id(session.id, session_id)
                return

    async def reset_id(self, id: str, session_id: str) -> bool:
        async with self._lock:
            item = self.by_id(id, session_id)
            if not item:
                return False
            del self._sessions[id]
            if item.active:
                assert item.workspace is not None
                group = self._group(session_id, item.workspace, item.access_mode, item.kind)
                if group:
                    group[0].active = True
        await item.close()
        return True

    async def close_session(self, session_id: str) -> None:
        async with self._lock:
            items = self.sessions(session_id)
            for item in items:
                del self._sessions[item.id]
        await asyncio.gather(*(item.close() for item in items))

    async def shutdown(self) -> None:
        async with self._lock:
            items = self.sessions()
            self._sessions.clear()
        await asyncio.gather(*(item.close() for item in items))

    def sessions(self, session_id: str | None = None) -> list[ShellSession]:
        return [
            s for s in self._sessions.values() if session_id is None or s.session_id == session_id
        ]

    def describe(self, session_id: str) -> list[dict[str, Any]]:
        return [session.report() for session in self.sessions(session_id)]


SHELLS = ShellManager()
