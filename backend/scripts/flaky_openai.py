"""OpenAI-compatible stub whose post-tool-call requests fail N times, then recover.

    MOCK_FAIL_TIMES=2 python flaky_openai.py --port 8098

First request (no tool result yet) -> one tool call. Requests that carry a tool
result fail with 503 until the counter runs out; then the normal streamed reply
is served. Used to exercise AmritaGO's retry + save-progress behaviour.
"""

from __future__ import annotations

import argparse
import json
import os
import time
from collections.abc import AsyncGenerator
from typing import Any

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse

app = FastAPI()

FAIL_TIMES = int(os.environ.get("MOCK_FAIL_TIMES", "0"))
STATUS = int(os.environ.get("MOCK_FAIL_STATUS", "503"))
REPLY = "重试成功后的最终回答。"
INTERNAL_TOOLS = {"agent_stop", "processing_message", "update_step"}

_fails_left = FAIL_TIMES
_hits: list[str] = []


def _reset() -> None:
    global _fails_left
    _fails_left = FAIL_TIMES
    _hits.clear()


def _completion(message: dict[str, Any], finish: str) -> dict[str, Any]:
    return {
        "id": "chatcmpl-mock",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "mock-model",
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
    }


@app.post("/v1/chat/completions")
async def completions(request: Request) -> Any:
    global _fails_left
    body = await request.json()
    stream = bool(body.get("stream"))
    msgs = body.get("messages") or []
    used_tool = any(m.get("role") == "tool" for m in msgs)
    if used_tool and _fails_left > 0:
        _fails_left -= 1
        _hits.append(f"fail:{STATUS}")
        return JSONResponse(
            {"error": {"message": "upstream exploded", "type": "server_error"}}, status_code=STATUS
        )
    if used_tool:
        _hits.append("ok")
        if not stream:
            return JSONResponse(_completion({"role": "assistant", "content": REPLY}, "stop"))
        return StreamingResponse(_reply_stream(), media_type="text/event-stream")

    tools = body.get("tools") or []
    names = [t["function"]["name"] for t in tools if isinstance(t, dict) and "function" in t]
    target = next((n for n in names if n not in INTERNAL_TOOLS), None)
    if target is None:
        # No tool to call: answer directly instead of failing the test run.
        return JSONResponse(_completion({"role": "assistant", "content": REPLY}, "stop"))
    tc = [
        {"id": "call_mock_1", "type": "function", "function": {"name": target, "arguments": "{}"}}
    ]
    if not stream:
        return JSONResponse(
            _completion({"role": "assistant", "content": None, "tool_calls": tc}, "tool_calls")
        )
    return StreamingResponse(_tool_stream(target), media_type="text/event-stream")


async def _tool_stream(target: str) -> AsyncGenerator[bytes, None]:
    chunk = {
        "id": "chatcmpl-mock",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": "mock-model",
        "choices": [
            {
                "index": 0,
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call_mock_1",
                            "type": "function",
                            "function": {"name": target, "arguments": "{}"},
                        }
                    ]
                },
                "finish_reason": None,
            }
        ],
    }
    yield f"data: {json.dumps(chunk)}\n\n".encode()
    stop = {
        "id": "c",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "m",
        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
    }
    yield f"data: {json.dumps(stop)}\n\n".encode()
    yield b"data: [DONE]\n\n"


async def _reply_stream() -> AsyncGenerator[bytes, None]:
    for piece in (REPLY[:5], REPLY[5:]):
        chunk = {
            "id": "c",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "m",
            "choices": [{"index": 0, "delta": {"content": piece}, "finish_reason": None}],
        }
        yield f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode()
    final = {
        "id": "c",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "m",
        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 20, "completion_tokens": 6, "total_tokens": 26},
    }
    yield f"data: {json.dumps(final)}\n\n".encode()
    yield b"data: [DONE]\n\n"


@app.post("/__reset")
async def reset() -> dict[str, Any]:
    _reset()
    return {"ok": True, "fail_times": FAIL_TIMES}


@app.post("/__set")
async def set_fails(payload: dict[str, Any]) -> dict[str, Any]:
    global FAIL_TIMES
    FAIL_TIMES = int(payload.get("fail_times", FAIL_TIMES))
    _reset()
    return {"ok": True, "fail_times": FAIL_TIMES}


@app.get("/__hits")
async def hits() -> dict[str, Any]:
    return {"hits": list(_hits), "fails_left": _fails_left}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8098)
    args = parser.parse_args()
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
