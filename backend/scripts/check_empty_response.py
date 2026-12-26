"""Self-check for the empty-response guard.

Run: `uv run --no-sync python scripts/check_empty_response.py`

Covers three things:

* a context build drops assistant messages that hold neither text nor a tool
  call, and the file is written without them too;
* a turn whose model returns nothing ends with the guard's notice, an `error`
  frame carrying `empty_response`, and a stored entry the client can retry from;
* the blank turn never reaches the next request's context.

The end-to-end half starts `scripts/mock_openai.py` with `MOCK_EMPTY=1` and the
app on a spare port, in a throwaway data directory.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DATA = tempfile.mkdtemp(prefix="amrita-empty-")
os.environ["AMRITA_GO_DATA"] = DATA

import httpx
import websockets
from amrita_core.types import MemoryModel, ToolResult
from amrita_core.types.message import Message

from app.runtime.agent_runtime import EMPTY_RESPONSE
from app.runtime.sessions import (
    context_path,
    load_context,
    prune_empty_assistants,
    save_context,
)

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable


def _ports() -> tuple[int, int]:
    with socket.socket() as app, socket.socket() as mock:
        app.bind(("127.0.0.1", 0))
        mock.bind(("127.0.0.1", 0))
        return app.getsockname()[1], mock.getsockname()[1]


os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost"
APP_PORT, MOCK_PORT = _ports()
BASE = f"http://127.0.0.1:{APP_PORT}"
WS = f"ws://127.0.0.1:{APP_PORT}/api/ws/chat"


def check_prune() -> None:
    """Only a silent assistant turn is dropped; everything else survives."""
    messages = [
        Message(role="user", content="看看目录"),
        Message(role="assistant", content=""),
        Message(role="assistant", content=None),
        Message(role="assistant", content="   "),
        Message(role="assistant", content="好的"),
        Message(role="assistant", content=None, tool_calls=[]),
        ToolResult(role="tool", name="read_file", content="a.txt", tool_call_id="t1"),
    ]
    kept = prune_empty_assistants(messages)
    roles = [message.role for message in kept]
    assert roles == ["user", "assistant", "tool"], roles
    assert kept[1].content == "好的"
    # An empty user prompt is the user's own message; it is not ours to drop.
    assert prune_empty_assistants([Message(role="user", content="")])[0].role == "user"
    print("prune ok")


async def check_context_round_trip() -> None:
    """A blank turn is filtered on read and never written back."""
    session = "s-empty"
    path = context_path(session)
    path.parent.mkdir(parents=True, exist_ok=True)
    legacy = MemoryModel(
        messages=[
            Message(role="user", content="你好"),
            Message(role="assistant", content=""),
            Message(role="user", content="再来一次"),
        ]
    )
    path.write_text(json.dumps(legacy.model_dump(mode="json")), encoding="utf-8")
    loaded = await load_context(session)
    assert [message.role for message in loaded.messages] == ["user", "user"]

    await save_context(
        session,
        MemoryModel(
            messages=[
                Message(role="user", content="你好"),
                Message(role="assistant", content=""),
            ]
        ),
    )
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert [item["role"] for item in raw["messages"]] == ["user"], raw["messages"]
    print("context round-trip ok")


def _wait_http(url: str, timeout: float = 30.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            httpx.get(url, timeout=1.0, trust_env=False)
            return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"{url} did not come up")


def _start_app() -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        [PY, "-m", "app", "--port", str(APP_PORT), "--data", DATA],
        cwd=ROOT.parent,
        env={**os.environ, "AMRITA_GO_DATA": DATA},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _start_mock(empty: bool) -> subprocess.Popen[bytes]:
    env = {**os.environ, "MOCK_EMPTY": "1" if empty else "0"}
    proc = subprocess.Popen(
        [PY, str(ROOT / "scripts" / "mock_openai.py"), "--port", str(MOCK_PORT)],
        cwd=ROOT,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        _wait_http(f"http://127.0.0.1:{MOCK_PORT}/docs")
    except Exception:
        proc.terminate()
        proc.wait(timeout=10)
        raise
    return proc


async def _collect(ws, limit: int = 400) -> list[dict]:
    events: list[dict] = []
    for _ in range(limit):
        raw = await asyncio.wait_for(ws.recv(), 60)
        event = json.loads(raw)
        events.append(event)
        if event.get("type") in {"done", "reject"}:
            break
    return events


async def _send(session_id: str, prompt: str, model: str, **extra) -> list[dict]:
    async with websockets.connect(f"{WS}?session_id={session_id}") as ws:
        await ws.send(
            json.dumps(
                {
                    "type": "send",
                    "session_id": session_id,
                    "message": prompt,
                    "model": model,
                    **extra,
                }
            )
        )
        return await _collect(ws)


async def check_end_to_end() -> None:
    mock = _start_mock(empty=True)
    app = _start_app()
    try:
        _wait_http(f"{BASE}/api/settings")
        async with httpx.AsyncClient(base_url=BASE, timeout=60, trust_env=False) as client:
            provider = (
                await client.post(
                    "/api/providers",
                    json={
                        "name": "mock",
                        "base_url": f"http://127.0.0.1:{MOCK_PORT}/v1",
                        "protocol": "openai",
                        "api_key": "sk-mock",
                        "max_context": 32000,
                        "max_output": 4000,
                        "models": [
                            {
                                "id": "mock-model",
                                "label": "mock",
                                "max_context": 32000,
                                "max_output": 4000,
                                "temperature": 0.3,
                                "top_p": 0.9,
                            }
                        ],
                    },
                )
            ).json()
            key = f"{provider['id']}::mock-model"
            activated = await client.post("/api/models/activate", json={"key": key})
            assert activated.status_code == 200, activated.text
            session_id = (await client.post("/api/sessions", json={"title": "empty"})).json()["id"]
            image_id = (await client.post("/api/sessions", json={"title": "image"})).json()["id"]

        events = await _send(session_id, "空回答演示", key, access="readonly")
        kinds = [event["type"] for event in events]
        assert kinds[-3:] == ["error", "turn_end", "done"], kinds
        assert events[-1]["usage"] == events[-2]["usage"] and events[-1]["usage"]
        usage = events[-1]["usage"]
        assert sum(usage["context_estimate"].values()) == usage["context_tokens"]
        assert "delta" not in kinds, kinds
        failures = [event for event in events if event["type"] == "error"]
        assert failures, kinds
        failure = failures[0]
        assert failure["message"] == EMPTY_RESPONSE, failure
        assert failure.get("empty_response") is True, failure
        assert failure.get("entry_id"), failure
        print("guard frame ok")

        async with httpx.AsyncClient(base_url=BASE, timeout=60, trust_env=False) as client:
            entries = (await client.get(f"/api/sessions/{session_id}/history")).json()["entries"]
        roles = [entry["role"] for entry in entries]
        assert roles == ["user", "assistant"], roles
        stored = entries[1]
        assert stored["content"] == "", stored
        assert stored["error"] == EMPTY_RESPONSE, stored
        assert stored["empty_response"] is True, stored
        assert stored["id"] == failure["entry_id"], (stored["id"], failure["entry_id"])
        assert stored["usage"]["context_estimate"] == usage["context_estimate"]
        print("stored entry ok")

        memory = await load_context(session_id)
        assert [message.role for message in memory.messages] == ["user"], memory.messages
        print("blank turn kept out of context: ok")
        image = {"kind": "image", "name": "demo.png", "url": "data:image/png;base64,AA=="}
        images = await _send(image_id, "", key, attachments=[image])
        image_error = next(item for item in images if item.get("empty_response"))

        # A second turn with a provider that answers must not see the blank turn.
        mock.terminate()
        mock.wait(timeout=10)
        mock = _start_mock(empty=False)
        for sid, failed in [(session_id, failure), (image_id, image_error)]:
            retry = {"type": "retry", "entry_id": failed["entry_id"], "access": "full"}
            if sid == session_id:
                attempts = await asyncio.gather(
                    _send(sid, "ignore this", "invalid-model", **retry),
                    _send(sid, "ignore this", "invalid-model", **retry),
                )
                assert sorted(r[0]["type"] for r in attempts) == ["reject", "start"], attempts
                result = next(r for r in attempts if r[0]["type"] == "start")
            else:
                result = await _send(sid, "ignore this", "invalid-model", **retry)
            assert result[0].get("retry_id") == failed["entry_id"], result[:2]
            if sid == session_id:
                assert result[0]["access"] == "readonly", result[0]
            assert result[-1]["type"] == "done" and any(e["type"] == "delta" for e in result)
            assert (await _send(sid, "", key, **retry))[0]["type"] == "reject"
            async with httpx.AsyncClient(base_url=BASE, trust_env=False) as client:
                history = (await client.get(f"/api/sessions/{sid}/history")).json()["entries"]
            assert len(history) == 2 and history[1]["content"].strip(), history
            assert history[0]["content"] == ("空回答演示" if sid == session_id else "")
            assert sum(m.role == "user" for m in (await load_context(sid)).messages) == 1
        print("text/image retries, original model, stale target rejection ok")
        async with websockets.connect(f"{WS}?session_id={session_id}&sync=1") as ws:
            assert json.loads(await asyncio.wait_for(ws.recv(), 5))["type"] == "idle"
        events = await _send(session_id, "现在正常回答", key)
        text = "".join(event.get("text", "") for event in events if event["type"] == "delta")
        assert text.strip(), [event["type"] for event in events]
        memory = await load_context(session_id)
        assert not any(
            message.role == "assistant"
            and not getattr(message, "tool_calls", None)
            and not (message.content or "").strip()
            for message in memory.messages
        ), memory.messages
        # The blank turn is gone; the prompts that followed it are not.
        assert [message.role for message in memory.messages].count("user") == 2, memory.messages
        print("next turn ok")
    finally:
        mock.terminate()
        app.terminate()
        for proc in (mock, app):
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()


async def main() -> int:
    check_prune()
    await check_context_round_trip()
    await check_end_to_end()
    print("EMPTY RESPONSE OK")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(asyncio.run(main()))
    finally:
        shutil.rmtree(DATA, ignore_errors=True)
