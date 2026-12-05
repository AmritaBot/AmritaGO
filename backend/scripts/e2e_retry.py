"""End-to-end test for retrying a failed model request and saving a failed turn.

Requires the app server on :8000 (or ``AMRITA_BASE``) and
``scripts/flaky_openai.py`` on :8098 (or ``MOCK_BASE``):

    python scripts/flaky_openai.py --port 8098 &
    python -m app &
    python scripts/e2e_retry.py

The stub answers the first request with a tool call and then fails every
request that carries a tool result, a set number of times, with a 503. The
OpenAI SDK retries a 503 three times on its own, so the two scenarios are:

* ``fail_times=5`` with two retries: the SDK spends three, the app retries
  once and the SDK succeeds on its second try. The turn completes, the tool ran
  exactly once, and the client saw one retry notice.
* ``fail_times=9`` with two retries: every attempt fails, the turn ends in an
  ``error`` frame, the finished tool pair is in ``context.json`` and the
  transcript holds the failed turn with its error.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

import httpx
import websockets

BASE = os.environ.get("AMRITA_BASE", "http://127.0.0.1:8000")
WS = BASE.replace("http://", "ws://") + "/api/ws/chat"
MOCK = os.environ.get("MOCK_BASE", "http://127.0.0.1:8098")
DATA = Path(os.environ.get("AMRITA_GO_DATA", Path.home() / ".amrita"))


async def run_turn(client: httpx.AsyncClient, label: str) -> tuple[str, list[dict]]:
    created = (await client.post("/api/sessions", json={"title": label})).json()
    session_id = created["id"]
    frames: list[dict] = []
    async with websockets.connect(f"{WS}?session_id={session_id}") as ws:
        await ws.send(
            json.dumps({"type": "send", "session_id": session_id, "message": "list the files"})
        )
        while True:
            frame = json.loads(await asyncio.wait_for(ws.recv(), 120))
            frames.append(frame)
            if frame["type"] == "done":
                break
    return session_id, frames


def meta(frames: list[dict], extra: str) -> list[dict]:
    return [
        frame
        for frame in frames
        if frame["type"] == "meta" and frame.get("metadata", {}).get("extra_type") == extra
    ]


async def check_rescued(client: httpx.AsyncClient) -> None:
    await client.post(f"{MOCK}/__set", json={"fail_times": 5})
    _, frames = await run_turn(client, "retry-rescued")
    kinds = [frame["type"] for frame in frames]
    assert "error" not in kinds, [f for f in frames if f["type"] == "error"]
    assert kinds[-1] == "done" and "turn_end" in kinds, kinds
    answer = "".join(frame["text"] for frame in frames if frame["type"] == "delta")
    assert "重试成功" in answer, answer
    # The tool ran once, before the failure; the retry resumed the request.
    assert kinds.count("tool_running") == 1, kinds
    retries = meta(frames, "retry")
    assert len(retries) == 1, retries
    assert "503" in retries[0]["content"], retries[0]
    hits = (await client.get(f"{MOCK}/__hits")).json()["hits"]
    assert hits.count("fail:503") == 5 and hits[-1] == "ok", hits
    print("rescued ok:", kinds.count("delta"), "deltas,", len(retries), "retry notice")


async def check_exhausted(client: httpx.AsyncClient) -> None:
    await client.post(f"{MOCK}/__set", json={"fail_times": 9})
    session_id, frames = await run_turn(client, "retry-exhausted")
    kinds = [frame["type"] for frame in frames]
    assert "turn_end" not in kinds, kinds
    errors = [frame for frame in frames if frame["type"] == "error"]
    assert len(errors) == 1, errors
    message = errors[0]["message"]
    assert "503" in message and "FallbackFailed" not in message, message
    assert "已保存" in message, message
    assert errors[0]["progress_saved"] is True, errors[0]
    retries = meta(frames, "retry")
    assert len(retries) == 2, retries

    history = (await client.get(f"/api/sessions/{session_id}/history")).json()["entries"]
    failed = [entry for entry in history if entry["role"] == "assistant"]
    assert len(failed) == 1 and failed[0]["error"], history
    assert failed[0]["id"] == errors[0]["entry_id"], (failed[0]["id"], errors[0]["entry_id"])
    assert any(e.get("metadata", {}).get("extra_type") == "retry" for e in failed[0]["trace"])

    context = json.loads((DATA / "sessions" / session_id / "context.json").read_text())
    roles = [message["role"] for message in context["messages"]]
    assert roles == ["user", "assistant", "tool"], roles
    assert not any(m["role"] == "assistant" and m.get("content") for m in context["messages"]), (
        "the half-written answer must not be in the context"
    )
    hits = (await client.get(f"{MOCK}/__hits")).json()["hits"]
    assert hits.count("fail:503") == 9, hits
    print("exhausted ok: tool pair kept, turn stored with its error")


async def main() -> int:
    parser = argparse.ArgumentParser()
    parser.description = __doc__
    _ = parser.parse_args()
    async with httpx.AsyncClient(base_url=BASE, timeout=30) as client:
        await client.post(
            "/api/providers",
            json={
                "id": "flaky",
                "name": "Flaky",
                "base_url": f"{MOCK}/v1",
                "api_key": "sk-test",
                "models": [{"id": "mock-model", "label": "Mock", "max_context": 32000}],
            },
        )
        await client.post("/api/models/activate", json={"key": "flaky::mock-model"})
        await client.patch(
            "/api/settings", json={"request_retry_enabled": True, "request_retry_max": 2}
        )
        await check_rescued(client)
        await check_exhausted(client)
    print("all ok")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
