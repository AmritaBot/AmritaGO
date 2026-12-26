"""Offline API, startup, access, skip and cleanup checks for scoped MCP servers."""

import asyncio
import json
import os
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from amrita_core.tools.mcp import MultiClientManager
from fastapi.testclient import TestClient


class Mock(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        streaming = body.get("stream", False)
        data = {"role": "assistant", "content": "ok"}
        choice = {"index": 0, "delta" if streaming else "message": data, "finish_reason": "stop"}
        payload = json.dumps(
            {
                "id": "chatcmpl-test",
                "model": "mock",
                "created": 1,
                "object": "chat.completion.chunk" if streaming else "chat.completion",
                "choices": [choice],
            }
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if streaming else "application/json")
        self.end_headers()
        self.wfile.write(
            (f"data: {payload}\n\ndata: [DONE]\n\n" if streaming else payload).encode()
        )


def check(root: Path, port: int) -> None:
    os.environ["AMRITA_GO_DATA"] = str(root)
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1"
    from check_mcp_catalog import preloaded

    from app.main import MCP, PATHS, app

    first = root / "a"
    other = root / "b"
    first.mkdir()
    other.mkdir()
    endpoint = "http://127.0.0.1:1/mcp"
    PATHS.mcp.write_text(json.dumps({"servers": [{"name": "slow", "transport": endpoint}]}))
    register = MultiClientManager.register
    started = threading.Event()
    cleaned = threading.Event()

    async def handshake(manager, client):
        if client.name == "slow":
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaned.set()
        return await register(manager, client)

    with (
        patch("app.capabilities.mcp_runtime.MCPClient", preloaded),
        patch.object(MultiClientManager, "register", handshake),
        TestClient(app) as api,
    ):
        assert started.wait(2)
        servers = api.get("/api/mcp").raise_for_status().json()["servers"]
        slow = servers[0]
        assert slow["scope"] == "global" and slow["connecting"]
        body = {
            "name": "slow",
            "scope": "workspace",
            "workspace": str(first),
            "transport": endpoint,
            "enabled": False,
        }
        project = api.post("/api/mcp", json=body).raise_for_status().json()
        assert project["id"] != slow["id"]
        assert api.post("/api/mcp", json=body).status_code == 409
        assert len(api.get("/api/mcp", params={"workspace": str(other)}).json()["servers"]) == 1

        def capabilities(folder):
            return (
                api.get("/api/capabilities", params={"workspace": str(folder), "access": "full"})
                .raise_for_status()
                .json()
            )

        assert not capabilities(first)["allowed_mcp"]
        assert capabilities(other)["allowed_mcp"] == ["slow"]
        route = "/api/mcp/" + project["id"]
        renamed = (
            api.put(route, json={**body, "name": "fast", "enabled": True}).raise_for_status().json()
        )
        assert renamed["id"] == project["id"] and renamed["connecting"]
        assert set(capabilities(first)["allowed_mcp"]) == {"fast", "slow"}
        assert capabilities(other)["allowed_mcp"] == ["slow"]
        assert any(name.startswith("mcp_ws_") for name in capabilities(first)["allowed_tools"])
        assert api.delete(route).raise_for_status().json()["ok"]
        provider = (
            api.post(
                "/api/providers",
                json={
                    "name": "mock",
                    "api_key": "sk-mock",
                    "protocol": "openai",
                    "base_url": f"http://127.0.0.1:{port}/v1",
                    "models": [{"id": "mock"}],
                },
            )
            .raise_for_status()
            .json()
        )
        sid = (
            api.post("/api/sessions", json={"title": "mcp", "workspace": str(other)})
            .raise_for_status()
            .json()["id"]
        )

        with api.websocket_connect(f"/api/ws/chat?session_id={sid}") as ws:
            for access in ("full", "readonly", "full"):
                ws.send_json(
                    {
                        "type": "send",
                        "message": "test",
                        "model": provider["id"] + "::mock",
                        "access": access,
                        "session_id": sid,
                    }
                )
                waits = []
                answer = ""
                while True:
                    event = ws.receive_json()
                    assert event["type"] not in ("reject", "error"), event
                    if event["type"] == "delta":
                        answer += event["text"]
                    if event["type"] == "mcp_wait":
                        waits.append(event["servers"])
                        if event["servers"]:
                            ws.send_json(
                                {
                                    "type": "mcp_skip",
                                    "stream_id": event["stream_id"],
                                    "session_id": sid,
                                }
                            )
                    if event["type"] == "done":
                        break
                assert waits == ([["slow"], []] if access == "full" else []), waits
                assert "ok" in answer, answer
        pending = MCP.get(slow["id"])
        assert pending is not None and pending.connecting
        session = next(s for s in api.get("/api/sessions").json()["sessions"] if s["id"] == sid)
        assert session["message_count"] == 3 and not session["waiting_approval"]
        assert (
            not api.post("/api/mcp/" + slow["id"] + "/toggle?enabled=false")
            .raise_for_status()
            .json()["connecting"]
        )
        assert cleaned.wait(2)
        assert not MCP.pending({slow["id"]})
        assert "connecting" not in json.loads(PATHS.mcp.read_text())["servers"][0]
    print("MCP background startup, scoped edits, override, isolation, per-turn skip and cleanup OK")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Mock) as http:
        threading.Thread(target=http.serve_forever, daemon=True).start()
        try:
            check(Path(tmp), http.server_port)
        finally:
            http.shutdown()
