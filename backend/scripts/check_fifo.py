"""WebSocket FIFO, priority, replay, and stale-stop check against temporary servers."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import websockets
from check_empty_response import BASE, MOCK_PORT, WS, _start_app, _start_mock, _wait_http


async def check(client: httpx.AsyncClient) -> None:
    provider = (
        (
            await client.post(
                "/api/providers",
                json={
                    "name": "mock",
                    "base_url": f"http://127.0.0.1:{MOCK_PORT}/v1",
                    "protocol": "openai",
                    "api_key": "sk-mock",
                    "models": [{"id": "one"}, {"id": "two"}],
                },
            )
        )
        .raise_for_status()
        .json()
    )
    key = provider["id"] + "::"
    sid = (await client.post("/api/sessions", json={"title": "queue"})).json()["id"]
    url = f"{WS}?session_id={sid}"
    events: list[dict[str, Any]] = []

    async def receive(socket: Any, kind: str, **fields: Any) -> dict[str, Any]:
        while True:
            event = json.loads(await asyncio.wait_for(socket.recv(), 10))
            if socket is sender:
                events.append(event)
            assert event["type"] not in {"reject", "error"}, event
            if event["type"] == kind and all(event.get(k) == v for k, v in fields.items()):
                return event
            assert event["type"] != "done", (kind, fields, event)

    async with websockets.connect(url) as sender, websockets.connect(url) as observer:

        async def send(kind: str, **fields: Any) -> None:
            await sender.send(json.dumps({"type": kind, **fields}))

        async def offer(message: str, **fields: Any) -> dict[str, Any]:
            await send("prompt_offer", message=message, stop=False, **fields)
            result = await receive(sender, "queued")
            assert result["replaced"] is None
            return result["handle"]

        await send("send", message="initial", model=key + "one", access="workspace")
        first = await receive(sender, "start")
        a = await offer("A", model=key + "two", access="readonly")
        b = await offer("B")
        c = await offer("C")
        d = await offer("remove me")
        await send("prompt_revoke", handle_id=d["id"])
        assert (await receive(sender, "unqueued"))["status"] == "revoked"
        state = await receive(observer, "queue_state", revision=5)
        assert state["queue"] == [a, b, c], state
        state = (await client.get(f"/api/streams/{sid}")).json()
        assert state["queue"] == [a, b, c] and state["pending"] == a
        await send("prompt_promote", handle_id=c["id"], stream_id=first["stream_id"])
        taken = await receive(sender, "prompt_taken")
        assert taken["handle"] == c and taken["queue"] == [a, b]
        start = await receive(sender, "start")
        assert start["entry_id"] == c["id"]
        await send("stop", mode="immediate", stream_id=first["stream_id"])
        await receive(sender, "stop_ack", accepted=False, reason="turn_finished")
        await send("prompt_promote", handle_id=c["id"])
        await receive(sender, "offer_rejected", handle_id=c["id"])
        async with websockets.connect(url + "&sync=1") as replay:
            assert (await receive(replay, "queue_state"))["queue"] == [a, b]
            assert await receive(replay, "prompt_taken") == taken
            assert (await receive(replay, "start"))["entry_id"] == c["id"]
        await receive(sender, "done")
        assert [e["handle"] for e in events if e["type"] == "prompt_taken"] == [c, a, b]
        assert [e["stopped"] for e in events if e["type"] == "turn_end"] == [
            True,
            False,
            False,
            False,
        ]
        starts = [e for e in events if e["type"] == "start"]
        assert [e["model"] for e in starts] == ["one", "one", "two", "one"], starts
        assert starts[2]["entry_id"] == a["id"] and starts[2]["access"] == "readonly"
        assert (await receive(observer, "queue_state", revision=9))["queue"] == []
        events.clear()
        await send("send", message="again", model=key + "one")
        await receive(sender, "start")
        await offer("D")
        await send("prompt_offer", message="interrupt", mode="immediate", stop=True)
        await receive(sender, "done")
        assert [e["handle"]["content"] for e in events if e["type"] == "prompt_taken"] == [
            "interrupt",
            "D",
        ]
        assert [e["stopped"] for e in events if e["type"] == "turn_end"] == [True, False, False]
        history = (await client.get(f"/api/sessions/{sid}/history")).json()["entries"]
        assert [e["content"] for e in history if e["role"] == "user"] == [
            "initial",
            "C",
            "A",
            "B",
            "again",
            "interrupt",
            "D",
        ]
        async with websockets.connect(url + "&sync=1") as replay:
            await receive(replay, "idle")
            assert (await receive(replay, "queue_state"))["queue"] == []
        print(
            "FIFO, promotion, per-item configuration, observer, replay, stale stop and priority OK"
        )


async def main() -> None:
    mock, app = _start_mock(empty=False), _start_app()
    try:
        _wait_http(BASE + "/api/settings")
        async with httpx.AsyncClient(base_url=BASE, trust_env=False) as client:
            await check(client)
    finally:
        for process in (app, mock):
            process.terminate()
            process.wait(timeout=10)


if __name__ == "__main__":
    asyncio.run(main())
