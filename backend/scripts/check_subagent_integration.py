"""Run real ChatObjects against a loopback OpenAI stub; no saved provider needed."""

from __future__ import annotations

import asyncio
import json
import os
import re
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, ClassVar

PROMPT = "parent-private-marker: delegate a file lookup and summarize it"
TASK = "Look up fixture.txt and report the value."
VALUE = "child-private-marker: 42"
RESULT = "The result is 42."
SUMMARY = "Parent verified 42."


class Mock(BaseHTTPRequestHandler):
    requests: ClassVar[list[dict[str, Any]]] = []

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.requests.append(body)
        messages = body["messages"]
        child = TASK in str([m for m in messages if m["role"] == "user"])
        results = [m["content"] for m in messages if m["role"] == "tool"]
        call = None
        content = "Invalid tool response"
        if child:
            if not results:
                call = ("file_read", {"path": "fixture.txt"})
            elif VALUE in str(results):
                content = RESULT
        elif not results:
            call = ("spawn_agent", {"name": "reader", "task": TASK})
        elif len(results) == 1:
            match = re.search(r'"agent_id"\s*:\s*"([^"]+)"', str(results[0]))
            if match:
                call = ("wait_agent", {"agent_id": match.group(1)})
        elif RESULT in str(results[-1]):
            content = SUMMARY
        stream = body.get("stream", False)
        data: dict[str, Any] = {"role": "assistant", "content": content}
        if call:
            tool = {
                "id": f"call_{call[0]}",
                "type": "function",
                "function": {"name": call[0], "arguments": json.dumps(call[1])},
            }
            if stream:
                tool["index"] = 0
            data = {"role": "assistant", "tool_calls": [tool]}
        prompt = 101 if child else 11
        usage = {"prompt_tokens": prompt, "completion_tokens": 3, "total_tokens": prompt + 3}
        base = {
            "id": f"chatcmpl-{len(self.requests)}",
            "object": "chat.completion.chunk" if stream else "chat.completion",
            "created": int(time.time()),
            "model": body["model"],
        }
        finish = "tool_calls" if call else "stop"
        if stream:
            chunk = dict(base, choices=[{"index": 0, "delta": data, "finish_reason": None}])
            end = dict(
                base, choices=[{"index": 0, "delta": {}, "finish_reason": finish}], usage=usage
            )
            response = f"data: {json.dumps(chunk)}\n\ndata: {json.dumps(end)}\n\ndata: [DONE]\n\n"
        else:
            response = json.dumps(
                dict(
                    base,
                    choices=[{"index": 0, "message": data, "finish_reason": finish}],
                    usage=usage,
                )
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.end_headers()
        self.wfile.write(response.encode())


async def check(port: int, root: Path) -> None:
    from amrita_core.types import ModelPreset

    from app.core.settings import load_settings
    from app.main import app
    from app.runtime.agent_runtime import run_turn
    from app.runtime.sessions import create_session, load_context, load_history
    from app.runtime.stream_hub import StreamChannel
    from app.runtime.subagents import MANAGER

    async with app.router.lifespan_context(app):
        settings = await load_settings()
        settings.active_workspace = str(root)
        (root / "fixture.txt").write_text(VALUE, encoding="utf-8")
        session = await create_session("subagent check", workspace=str(root))
        preset = ModelPreset(
            name="mock",
            model="mock",
            protocol="openai",
            base_url=f"http://127.0.0.1:{port}/v1",
            api_key="mock",
        )
        channel = StreamChannel(session.id)
        await asyncio.wait_for(
            run_turn(
                channel,
                session_id=session.id,
                user_input=PROMPT,
                settings=settings,
                preset=preset,
                requested_access="readonly",
            ),
            timeout=30,
        )
        tasks = MANAGER.describe(session.id)
        history = await load_history(session.id)
        assert len(history) == 2 and history[-1].content == SUMMARY, (
            tasks,
            history[-1],
            channel.turn_summary,
        )
        assert (
            len(tasks) == 1 and tasks[0]["status"] == "completed" and tasks[0]["result"] == RESULT
        ), tasks
        # ReAct may issue a separate no-tools completion after tool selection.
        # Count actual wire requests independently of both billing backends.
        parent_calls = child_calls = 0
        parent_tools = child_tools = False
        for body in Mock.requests:
            names = {t["function"]["name"] for t in body.get("tools") or []}
            messages = body["messages"]
            if TASK in str([m for m in messages if m["role"] == "user"]):
                child_calls += 1
                assert PROMPT not in str(messages)
                if names:
                    child_tools = True
                    # agent_stop is ReAct's internal control signal, not a plugin tool.
                    assert names - {"agent_stop"} == {"file_read", "file_search", "file_list"}, (
                        names
                    )
            else:
                parent_calls += 1
                assert PROMPT in str(messages) and VALUE not in str(messages)
                if names:
                    parent_tools = True
                    assert {"spawn_agent", "wait_agent"} <= names
                    assert not names.intersection({"file_write", "unix_run", "pwsh_run"})
        assert parent_tools and child_tools and parent_calls >= 3 and child_calls >= 2
        assert VALUE not in str((await load_context(session.id)).messages)
        usage = history[-1].usage
        assert usage and usage.total_tokens == parent_calls * 14 + child_calls * 104, usage
        assert usage.requests == len(Mock.requests) and usage.context_tokens == 11, usage
        assert usage.rounds == parent_calls and usage.tool_calls == 2, usage
        print(
            "PASS: spawn -> isolated readonly file_read -> wait -> summary; "
            f"{parent_calls} parent + {child_calls} child calls, {usage.total_tokens} tokens, "
            f"parent context {usage.context_tokens}"
        )


def main() -> None:
    with (
        tempfile.TemporaryDirectory() as data,
        tempfile.TemporaryDirectory() as root,
        ThreadingHTTPServer(("127.0.0.1", 0), Mock) as server,
    ):
        os.environ["AMRITA_GO_DATA"] = data
        os.environ["NO_PROXY"] = "127.0.0.1,localhost"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            asyncio.run(check(server.server_port, Path(root)))
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
