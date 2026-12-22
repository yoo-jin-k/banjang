import subprocess
from pathlib import Path

import pytest

from banjang.git import BRANCH_PREFIX, create_worktree, git, remove_worktree, snapshot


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
