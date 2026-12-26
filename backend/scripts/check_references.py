"""Exercise real mention resolution, isolation and retry snapshots with temporary data."""

from __future__ import annotations

import asyncio
import os
import tempfile
from pathlib import Path


async def check(root: Path) -> None:
    from app.runtime.references import reference_text, resolve_references, search_mentions
    from app.runtime.sessions import HistoryEntry, append_history, archive_session, create_session

    workspace = root / "project"
    src = workspace / "src"
    src.mkdir(parents=True)
    other = root / "other"
    other.mkdir()
    path = src / "示例 file.py"
    path.write_text("first\nsecond\nlast\n", encoding="utf-8")
    (workspace / ".gitignore").write_text("*.tmp\n")
    (src / ".gitignore").write_text("!keep.tmp\nprivate.txt\n")
    for name in ["keep.tmp", "ignore.tmp", "private.txt", ".env.local"]:
        (src / name).write_text("fixture")
    (workspace / "binary").write_bytes(b"\x00\x00")
    (other / "secret").write_text("not visible")
    if os.name == "posix":
        (src / "link").symlink_to(other, target_is_directory=True)
        (src / "hardlink").hardlink_to(other / "secret")
    current = await create_session("Current", workspace=str(workspace))
    source = await create_session("Reference", workspace=str(workspace))
    archived = await create_session("Old", workspace=str(workspace))
    await archive_session(archived.id)
    outside = await create_session("Outside", workspace=str(other))
    for role in ("system", "tool"):
        await append_history(source.id, HistoryEntry(role=role, content="internal"))
    await append_history(source.id, HistoryEntry(role="user", content="question <pwd>secret</pwd>"))
    await append_history(
        source.id,
        HistoryEntry(
            role="assistant",
            content="answer sk-123456789012345",
            trace=[{"text": "internal"}],
            attachments=[{"name": "internal"}],
        ),
    )
    sid = current.id
    hits = (await search_mentions(sid))["items"]
    assert [x["sessionId"] for x in hits if x["kind"] == "session"] == [source.id], hits
    names = {item["name"] for item in hits}
    assert {"示例 file.py", "keep.tmp"} <= names
    assert names.isdisjoint({"ignore.tmp", "private.txt", ".env.local", "hardlink", "secret"})
    assert (await search_mentions(sid, "srfpy", "file"))["items"][0]["name"] == path.name
    assert (await search_mentions(sid, "REFER", "session"))["items"][0]["sessionId"] == source.id
    file = {
        "kind": "file",
        "id": "a",
        "name": "forged",
        "path": f"src/{path.name}",
        "snapshot_id": "forged",
    }
    session = {"kind": "session", "id": "b", "sessionId": source.id}
    image = {"kind": "image", "url": "data:image/png;base64,FAKE"}
    a, b, c = await resolve_references(
        sid, str(workspace), [dict(file, startLine=2), session, image]
    )
    assert a["snapshot_id"] != "forged" and a["name"] == path.name and c == image
    frozen = reference_text(a)
    assert "second" in frozen and "first" not in frozen and "last" not in frozen
    history = reference_text(b)
    assert "question" in history and "answer" in history
    assert not any(word in history for word in ["internal", "secret", "sk-12345678"])
    path.write_text("first\nupdated\nlast")
    refreshed = (await resolve_references(sid, None, [a]))[0]
    assert reference_text(a) == frozen and "updated" in reference_text(refreshed)
    assert a["snapshot_id"] != refreshed["snapshot_id"]
    for invalid in [dict(a, snapshot_id="../../escape"), dict(a, name="altered")]:
        try:
            reference_text(invalid)
        except ValueError:
            pass
        else:
            raise AssertionError(invalid)
    for attempt in [
        search_mentions("../no"),
        resolve_references(sid, str(other), [file]),
        resolve_references(sid, None, [file] * 9),
        resolve_references(sid, None, [dict(file, startLine=1, endLine=0)]),
        resolve_references(sid, None, [dict(file, startLine=99)]),
        *(
            resolve_references(sid, None, [dict(session, sessionId=x)])
            for x in (outside.id, sid, archived.id, "../escape")
        ),
        *(
            resolve_references(sid, None, [dict(file, path=x)])
            for x in (
                "../other/secret",
                str(path),
                "src/link/secret",
                "src/hardlink",
                "src/private.txt",
                "src/ignore.tmp",
                "src/.env.local",
                "binary",
            )
        ),
    ]:
        try:
            await attempt
        except ValueError:
            pass
        else:
            raise AssertionError("accepted an invalid reference")
    path.write_text("A" * 100_000)
    refs = await resolve_references(sid, None, [dict(file, id=str(i)) for i in range(8)])
    assert sum(reference_text(ref).count("A") for ref in refs) <= 40_000
    print("Mention search, line ranges, workspace isolation, redaction, budgets and retry OK")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        os.environ["AMRITA_GO_DATA"] = str(Path(directory) / "state")
        asyncio.run(check(Path(directory)))
