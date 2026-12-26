"""Bounded change capture on an unversioned workspace with pre-existing edits."""

import asyncio
import json
import os
import tempfile
from pathlib import Path


def check() -> None:
    with tempfile.TemporaryDirectory() as project:
        root = Path(project)
        os.environ["AMRITA_GO_DATA"] = str(root / "private")
        asyncio.run(run(root))


async def run(root: Path) -> None:
    from app.runtime.changes import begin_changes, finish_changes, read_changes
    from app.runtime.sessions import clear_session, create_session, meta_path, save_meta

    meta = await create_session(workspace=str(root))
    other = await create_session(workspace=str(root))
    (root / ".gitignore").write_text("ignored/\n")
    (root / "ignored").mkdir()
    (root / "ignored/unrelated").write_text("ignore")
    (root / "pending").write_text("existing uncommitted change")
    (root / "src").write_text("previous edit\nold\n")
    (root / "remove").write_text("removed\n")
    (root / "undo").write_text("same")
    (root / "sensitive").write_text("api_key = do-not-store")
    assert await begin_changes(str(root), "readonly") is None
    before = await begin_changes(str(root), "workspace")
    assert before
    (root / "src").write_text("previous edit\nnew\n")
    (root / "undo").write_text("same")
    (root / "remove").unlink()
    (root / "added").write_text("hello\n")
    (root / "sensitive").write_text("public only")
    (root / "ignored/unrelated").write_text("do-not-store")
    (root / ".env.local").write_text("do-not-store")
    (root / "binary").write_bytes(b"\x00do-not-store")
    (root / "large").write_bytes(b"a" * 200000)
    (root / "link").symlink_to(meta_path(other.id))
    (root / "hard").hardlink_to(meta_path(other.id))
    await finish_changes(meta.id, before, "turn")
    saved = await read_changes(meta.id)
    assert "do-not-store" not in json.dumps(saved)
    changes = {item["path"]: item for item in saved["turns"][0]["files"]}
    assert set(changes) == {"src", "remove", "added", "sensitive", "binary", "large"}, changes
    assert changes["src"]["added"] == changes["src"]["removed"] == 1
    assert changes["src"]["diff"][-2:] == ["-old", "+new"]
    assert changes["remove"]["kind"] == "D" and changes["added"]["kind"] == "A"
    assert all("diff" not in changes[key] for key in ("sensitive", "binary", "large"))
    assert not (await read_changes(other.id))["turns"]
    meta.workspace = str(root / "ignored")
    await save_meta(meta)
    assert not (await read_changes(meta.id))["turns"]
    meta.workspace = str(root)
    await save_meta(meta)
    await clear_session(meta.id)
    assert not (await read_changes(meta.id))["turns"]
    print("Changes: unversioned workspace, baseline, safe previews, links, isolation and clear OK")


if __name__ == "__main__":
    check()
