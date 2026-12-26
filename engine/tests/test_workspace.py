import os
import subprocess
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from banjang.server import workspace
from banjang.server.app import create_app
from banjang.store import EventStore
from banjang.wiring import WorkflowRun, worktree_diff
from banjang.workflow import Workflow

BASE = "/api/workspace/"


def git(repo, *args):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=repo)


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    git(root, "init", "--template=", "-b", "main")
    git(root, "config", "user.email", "local@example.invalid")
    git(root, "config", "user.name", "local")
    git(root, "config", "commit.gpgsign", "false")
    return root


@pytest.fixture
def client(tmp_path):
    with TestClient(
        create_app(tmp_path / "db", "test"), headers={"Authorization": "Bearer test"}
    ) as client:
        yield client


def read(client, repo, kind, **params):
    response = client.get(BASE + kind, params={"repo": str(repo), **params})
    assert response.status_code == 200, response.text
    return response.json()


def snapshot(repo):
    return (
        (repo / ".git/index").read_bytes(),
        {
            path: path.read_bytes()
            for path in (repo / ".git/objects").rglob("*")
            if path.is_file()
        },
        git(repo, "show-ref", "--head"),
        git(repo, "status", "--porcelain", "-z"),
    )


def test_changes(client, repo, tmp_path):
    for name in ["old", "deleted", "edited", "staged", "unchanged"]:
        (repo / name).write_text(name + "\n")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    git(repo, "mv", "old", "new")
    (repo / "deleted").unlink()
    (repo / "staged").write_text("staged only\n")
    git(repo, "add", "staged")
    (repo / "edited").write_text("one\ntwo\n")
    (repo / ".gitignore").write_text("ignore\n")
    (repo / "ignore").write_text("ignored")
    special = ["-option", ":magic", "한 글\n이름"]
    for name in special:
        (repo / name).write_text("hello\n")
    marker = tmp_path / "called"
    git(repo, "config", "diff.external", f"touch {marker} && true")
    git(repo, "config", "diff.custom.textconv", f"touch {marker} && cat")
    (repo / ".gitattributes").write_text("edited diff=custom\n")
    before = snapshot(repo)
    files = read(client, repo, "files")
    assert files["branch"] == "main"
    assert not {"old", "deleted", "ignore"}.intersection(files["files"])
    rows = {r["path"]: r for r in read(client, repo, "changes")["changes"]}
    assert rows["new"]["old_path"] == "old"
    assert rows["new"]["status"] == "renamed"
    assert rows["deleted"]["status"] == "deleted"
    assert rows["staged"]["status"] == "modified"
    assert rows["edited"]["additions"] == 2
    assert rows["edited"]["deletions"] == 1
    assert "ignore" not in rows
    assert "unchanged" not in rows
    for name in special:
        assert rows[name]["status"] == "added"
        assert read(client, repo, "file", path=name)["content"] == "hello\n"
        assert "+hello" in read(client, repo, "diff", path=name)["content"]
    assert "rename from old" in read(client, repo, "diff", path="new")["content"]
    assert "-deleted" in read(client, repo, "diff", path="deleted")["content"]
    assert "+one" in read(client, repo, "diff", path="edited")["content"]
    assert snapshot(repo) == before
    assert not marker.exists()


def test_unborn(client, repo):
    values = {"binary": b"x\0", "invalid_utf8": b"\xff", "too_large": b"a" * 1048577}
    for name, data in values.items():
        (repo / name).write_bytes(data)
    (repo / "text").write_text("ok")
    git(repo, "add", "text")
    rows = {r["path"]: r for r in read(client, repo, "changes")["changes"]}
    assert rows["binary"]["additions"] is None
    assert all(row["status"] == "added" for row in rows.values())
    for name in values:
        for kind in ("file", "diff"):
            assert read(client, repo, kind, path=name)["reason"] == name


def test_blocked(client, repo, tmp_path):
    (repo / "dir").mkdir()
    (repo / "dir/data").write_text("safe")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "initial")
    (repo / "dir/data").unlink()
    (repo / "dir").rmdir()
    (tmp_path / "data").write_text("outside")
    (repo / "dir").symlink_to(tmp_path)
    (repo / "link").symlink_to(tmp_path / "data")
    os.mkfifo(repo / "pipe")
    assert not read(client, repo, "files")["files"]
    for name in ["../data", str(tmp_path / "data"), "dir/data", "link", "pipe"]:
        for kind in ("file", "diff"):
            result = client.get(BASE + kind, params={"repo": str(repo), "path": name})
            if name == "link" and kind == "diff":
                assert result.status_code == 200
                assert str(tmp_path / "data") in result.json()["content"]
                assert "outside" not in result.text
            else:
                assert result.status_code == 422


def test_target(client, repo, tmp_path):
    url = BASE + "files"
    assert client.get(url).status_code == 422
    assert client.get(url, params={"repo": str(repo), "run_id": "x"}).status_code == 422
    with TestClient(create_app(tmp_path / "db", "test")) as anonymous:
        assert anonymous.get(url).status_code == 401
    git(repo, "commit", "--allow-empty", "-m", "base")
    with closing(EventStore(tmp_path / "db")) as store:
        key = store.start_run("task", repo)
        flow = Workflow(name="test", task="task", repo=repo)
        wt = WorkflowRun.start(store, flow, run_id=key).worktree
        try:
            (wt.path / "feature").write_text("change\n")
            git(wt.path, "add", ".")
            git(wt.path, "commit", "-m", "feature")
            assert "b/feature" in worktree_diff(wt)
            result = client.get(BASE + "changes", params={"run_id": key})
            assert result.json()["changes"][0]["path"] == "feature"
        finally:
            git(repo, "worktree", "remove", str(wt.path))
        assert client.get(url, params={"run_id": key}).status_code == 409


def test_candidates_only(client, repo, monkeypatch):
    (repo / "same").write_text("unchanged")
    (repo / "edit").write_text("before")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    (repo / "edit").write_text("after")
    original = workspace.command
    opened = []
    hashed = []
    open_file = workspace.open_file

    def track_open(root, name, *args):
        opened.append(name)
        return open_file(root, name, *args)

    def track_command(root, *args, **kwargs):
        result = original(root, *args, **kwargs)
        extra = kwargs.get("extra") or {}
        if "GIT_INDEX_FILE" in extra:
            assert root == repo
            folder = Path(extra["GIT_INDEX_FILE"]).parent
            assert {path.name for path in folder.iterdir()} <= {"index", "objects"}
            if args[0] == "hash-object":
                hashed.append(kwargs["data"])
            if args[0] == "update-index":
                assert b"same" not in kwargs["data"]
        return result

    monkeypatch.setattr(workspace, "command", track_command)
    monkeypatch.setattr(workspace, "open_file", track_open)
    assert read(client, repo, "files")["files"] == ["edit", "same"]
    assert not opened
    assert read(client, repo, "file", path="same")["content"] == "unchanged"
    assert opened == ["same"]
    assert read(client, repo, "changes")["changes"][0]["path"] == "edit"
    assert "+after" in read(client, repo, "diff", path="edit")["content"]
    assert hashed == [b"after", b"after"]
    assert opened == ["same", "edit", "edit"]


def test_change_limit(client, repo, monkeypatch):
    monkeypatch.setattr(workspace, "CHANGE_LIMIT", 2)
    (repo / "z").write_text("before\n")
    git(repo, "add", "z")
    git(repo, "commit", "-m", "base")
    (repo / "z").write_text("after\n")
    (repo / "b").write_text("second\n")
    assert not read(client, repo, "changes")["truncated"]
    (repo / "a").write_text("first\n")
    open_file = workspace.open_file

    def limited_open(root, name):
        assert name != "b"
        return open_file(root, name)

    monkeypatch.setattr(workspace, "open_file", limited_open)
    result = read(client, repo, "changes")
    assert result["truncated"]
    assert {row["path"] for row in result["changes"]} == {"a", "z"}
    for row in result["changes"]:
        assert read(client, repo, "diff", path=row["path"])["content"]


def test_large_changes(client, repo, monkeypatch):
    (repo / "existing").write_text("small")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    for name in ("new", "existing"):
        (repo / name).write_bytes(b"x" * (workspace.LIMIT + 1))
    before = snapshot(repo)

    def unexpected_open(*args):
        pytest.fail("큰 파일의 본문을 열었습니다.")

    monkeypatch.setattr(workspace, "open_file", unexpected_open)
    rows = {r["path"]: r for r in read(client, repo, "changes")["changes"]}
    assert rows["new"]["status"] == "added"
    assert rows["existing"]["status"] == "modified"
    for name, row in rows.items():
        assert row["additions"] is None and row["deletions"] is None
        assert read(client, repo, "diff", path=name)["reason"] == "too_large"
    assert snapshot(repo) == before


def test_global_ignore_and_normalization(client, repo, tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    ignore = tmp_path / "ignore"
    ignore.write_text("hidden\n")
    git(repo, "config", "--global", "core.excludesFile", str(ignore))
    git(repo, "config", "core.autocrlf", "true")
    (repo / "hidden").write_text("ignored")
    (repo / "tracked").write_bytes(b"base\r\n")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    assert read(client, repo, "files")["files"] == ["tracked"]
    assert not read(client, repo, "changes")["changes"]
    (repo / "tracked").write_text("staged\n")
    git(repo, "add", "tracked")
    (repo / "tracked").write_bytes(b"base\r\n")
    assert not read(client, repo, "changes")["changes"]


def test_changed_link(client, repo, tmp_path):
    link = repo / "link"
    link.symlink_to("previous")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "base")
    link.unlink()
    target = tmp_path / "target"
    target.write_text("outside content")
    link.symlink_to(target)
    row = read(client, repo, "changes")["changes"][0]
    assert row["path"] == "link" and row["status"] == "modified"
    patch = read(client, repo, "diff", path="link")["content"]
    assert "-previous" in patch and f"+{target}" in patch
    assert "outside content" not in patch


def test_conflict(client, repo):
    for branch in ("base", "other", "main"):
        if branch == "other":
            git(repo, "switch", "-c", branch)
        elif branch == "main":
            git(repo, "switch", branch)
        (repo / "shared").write_text(branch + "\n")
        git(repo, "add", ".")
        git(repo, "commit", "-m", branch)
    with pytest.raises(subprocess.CalledProcessError):
        git(repo, "merge", "other")
    before = snapshot(repo)
    assert read(client, repo, "changes")["changes"][0]["status"] == "conflicted"
    assert "<<<<<<<" in read(client, repo, "diff", path="shared")["content"]
    assert snapshot(repo) == before
    (repo / "shared").write_text("main\n")
    assert read(client, repo, "changes")["changes"][0]["status"] == "conflicted"
