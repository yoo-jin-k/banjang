import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

import pytest

from banjang import git as repository
from banjang.git import (
    BRANCH_PREFIX,
    GitError,
    create_worktree,
    git,
    remove_worktree,
    snapshot,
)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    path = tmp_path / "repo"
    path.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=path, check=True)
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=path, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "commit",
            "-qm",
            "init",
        ],
        cwd=path,
        check=True,
    )
    return path


def test_worktree_is_isolated_and_cleaned(repo: Path) -> None:
    before = snapshot(repo)
    wt = create_worktree(repo, name="case1")
    try:
        (wt.path / "b.txt").write_text("b\n", encoding="utf-8")
        assert snapshot(repo) == before
    finally:
        remove_worktree(wt)
    assert snapshot(repo) == before
    assert not wt.path.exists()
    assert git(repo, "branch", "--list", f"{BRANCH_PREFIX}*").strip() == ""


@pytest.mark.parametrize(
    ("existing", "expected"),
    [
        ([], "feature/file_viewer"),
        (["feature/File_Viewer"], "feature/file_viewer_2"),
        (["feature/file_viewer", "feature/file_viewer_2"], "feature/file_viewer_3"),
        (["feature"], "feature_file_viewer"),
        (["FEATURE", "feature_file_viewer"], "feature_file_viewer_2"),
        (["feature/file_viewer/old"], "feature_file_viewer"),
    ],
)
def test_work_branch(repo, existing, expected):
    for branch in existing:
        git(repo, "branch", branch)
    before = git(repo, "show-ref")
    wt = create_worktree(repo, branch="feature/file_viewer")
    try:
        assert wt.branch == expected
        assert git(wt.path, "branch", "--show-current").strip() == expected
        assert wt.path.parent.name.startswith("banjang-wt-")
    finally:
        remove_worktree(wt)
    assert git(repo, "show-ref") == before


def test_branch_created_after_listing(repo, monkeypatch):
    branch = "fix/login_timeout"

    def race(folder, *args):
        if args[:4] == ("worktree", "add", "-b", branch):
            git(repo, "branch", branch)
        return git(folder, *args)

    monkeypatch.setattr(repository, "git", race)
    wt = create_worktree(repo, branch=branch)
    try:
        assert wt.branch == branch + "_2"
    finally:
        remove_worktree(wt)
    assert git(repo, "rev-parse", branch) == git(repo, "rev-parse", "HEAD")


def test_concurrent_worktrees(repo):
    ready = Barrier(2, timeout=5)

    def start():
        ready.wait()
        return create_worktree(repo, branch="docs/readme")

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(start) for _ in range(2)]
        trees = [job.result() for job in jobs]
    try:
        assert {wt.branch for wt in trees} == {"docs/readme", "docs/readme_2"}
        assert len({wt.path for wt in trees}) == 2
    finally:
        for wt in trees:
            remove_worktree(wt)


def test_branch_changed_before_cleanup(repo):
    wt = create_worktree(repo, branch="refactor/chat_screen")
    git(wt.path, "switch", "-c", "user")
    try:
        remove_worktree(wt)
        assert git(wt.path, "branch", "--show-current").strip() == "user"
        assert git(repo, "branch", "--list", wt.branch)
    finally:
        git(wt.path, "switch", wt.branch)
        remove_worktree(wt)


def test_bad_base_propagates(repo):
    with pytest.raises(GitError) as error:
        create_worktree(repo, base="missing-base", branch="fix/login")
    assert "missing-base" in str(error.value)
    assert not git(repo, "branch", "--list", "fix/*")


def test_creation_failure_preserves_switched_worktree(repo, monkeypatch):
    paths = []

    def fail_after_switch(folder, *args):
        result = git(folder, *args)
        if args[:2] == ("worktree", "add"):
            path = Path(args[4])
            paths.append(path)
            git(path, "switch", "-c", "user")
            git(path, "rev-parse", "--verify", "missing-ref")
        return result

    monkeypatch.setattr(repository, "git", fail_after_switch)
    with pytest.raises(GitError, match="missing-ref"):
        create_worktree(repo, branch="fix/login")
    (path,) = paths
    try:
        assert git(path, "branch", "--show-current").strip() == "user"
        assert git(repo, "branch", "--list", "fix/login")
    finally:
        git(repo, "worktree", "remove", str(path))
        path.parent.rmdir()
