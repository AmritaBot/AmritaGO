"""A short model-written title for a session's first turn.

The fallback is the first line of the user's prompt, truncated. A model call
is better, but it is slow and can fail, so it runs *after* the turn committed
and never blocks the answer: nothing in here may raise into the caller.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import cast

from amrita_core.config import get_config
from amrita_core.libchat import call_completion, get_last_response, text_generator
from amrita_core.types import CONTENT_LIST_TYPE, Message, ThinkingConfig
from amrita_core.types.preset import ModelPreset, resolve_max_output
from amrita_core.usage import SessionUsageProxy
from amrita_sense.logging import logger

from app.runtime.billing import TurnUsage
from app.runtime.sessions import get_meta, record_turn_usage, save_meta
from app.runtime.stream_hub import NOTIFY

TITLE_MAX_LEN = 40
TITLE_TIMEOUT = 30.0
# Reasoning models spend budget on the chain of thought; too small and the
# visible line never arrives.
TITLE_MAX_OUTPUT = 2048
# The title only needs the topic, so the tail of the transcript is enough.
_DIGEST_LIMIT = 1200

_PROMPT = """你是会话的「命名员」，任务只有一个：给这段对话起一个短名字。

这不是摘要，也不是上下文压缩。不要保留信息、不要分点、不要标题、不要复述内容，
读的人只看这一行字判断「这条会话是聊什么的」。写多了就是错。

硬性要求：
1. 输出一句中文短语，不超过 16 个汉字，不带标点结尾。
2. 不要 Markdown：不要 #、*、-、`、代码块，不要「摘要」「总结」「会话」这类词。
3. 不要以「用户」「对话」开头做转述，直接给主题。
4. 不要引号、不要解释、不要输出多行。
5. 输入里若出现「## 全量摘要」之类的小标题，那只是早先压缩留下的残留，无视它。

示例：
输入：讨论了把 WebUI 插件构建套件独立发到 npm，并处理 trusted publisher 与 OIDC
输出：插件构建套件独立发布

输入：排查图片下载被 fake-ip 网段校验误拒，顺带修了日用量重复插入
输出：fake-ip 图片误拒修复

输入：问 PR #362 的 CI 状态、版本号要不要 bump，最后合并
输出：PR 合并与版本号

反例（出现即视为失败）：「## 全量摘要」「这是一段关于插件的对话，主要……」「摘要：插件开发」
"""

_SPACE_RE = re.compile(r"\s+")


def digest(messages: CONTENT_LIST_TYPE) -> str:
    """The tail of the transcript as plain text, role by role."""
    body = "".join(text_generator(messages, split_role=True)).strip()
    return body[-_DIGEST_LIMIT:]


def clean(raw: str) -> str | None:
    """Normalise the model's one line; `None` when nothing usable came back."""
    text = (raw or "").strip()
    if not text:
        return None
    # A model may add a sentence of explanation; only the first line is the title.
    text = text.splitlines()[0].strip()
    text = text.strip("\"'“”‘’`「」『』 ")
    text = _SPACE_RE.sub(" ", text).strip()
    # Brackets and @ would read as a link or a mention in the sidebar.
    text = text.replace("[", "【").replace("]", "】").replace("@", "＠")
    if not text:
        return None
    return text[:TITLE_MAX_LEN]


async def generate_title(
    messages: CONTENT_LIST_TYPE,
    *,
    preset: ModelPreset,
    ledger: SessionUsageProxy,
) -> tuple[str | None, TurnUsage | None]:
    """`(title, usage)`; both are `None` when the call failed or timed out."""
    body = digest(messages)
    if not body:
        return None, None
    request = cast(
        CONTENT_LIST_TYPE,
        [
            Message(role="system", content=_PROMPT),
            Message(role="user", content=body),
        ],
    )
    budget = max(resolve_max_output(preset, get_config()), TITLE_MAX_OUTPUT)
    request_preset = preset.model_copy(
        update={
            "max_output": budget,
            # Native thinking shares the output budget with the visible line.
            "thinking_config": ThinkingConfig(
                thinking_type="disabled",
                enable_thinking=False,
                thinking_effort=None,
            ),
        }
    )
    try:
        response = await asyncio.wait_for(
            get_last_response(call_completion(request, preset=request_preset, usage=ledger)),
            timeout=TITLE_TIMEOUT,
        )
    except Exception as exc:  # a provider failure must not surface as a broken turn
        logger.opt(exception=exc, colors=True).warning("生成会话标题失败。")
        return None, None
    if not isinstance(response.content, str) or not response.content.strip():
        logger.warning("会话标题为空：思考可能耗尽了输出预算，本次跳过。")
        return None, None
    usage = ledger.extra_total
    spent = TurnUsage(
        prompt_tokens=usage.prompt_tokens or 0,
        completion_tokens=usage.completion_tokens or 0,
        total_tokens=usage.total_tokens or 0,
        cache_hit=usage.cache_hit or 0,
        cache_creation=usage.cache_creation or 0,
        requests=1,
        rounds=1,
        workflow="title",
        preset=preset.name,
        model=preset.model,
    )
    return clean(response.content), spent


async def apply_title(
    session_id: str,
    title: str,
    *,
    only_if: str | None = None,
    usage: TurnUsage | None = None,
) -> bool:
    """Write `title` to the session and tell every open viewer.

    `only_if` guards the background case: the user may have renamed the session
    while the model was still thinking, and that rename must win. Usage is
    recorded even when the title is not, because the tokens were spent.
    """
    meta = await get_meta(session_id)
    if meta is None:
        return False
    if usage is not None:
        _, meta = await record_turn_usage(session_id, usage)
        if meta is None:
            return False
    if only_if is not None and meta.title != only_if:
        return False
    meta.title = title
    await save_meta(meta)
    frame = json.dumps({"type": "title", "title": title}, ensure_ascii=False)
    await NOTIFY.notify(session_id, frame)
    return True


__all__ = ["apply_title", "clean", "digest", "generate_title"]
