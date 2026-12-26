import os
import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from .runner import CommandResult, run_command

BRANCH_PREFIX = "banjang/poc-"


class GitError(RuntimeError):
    """git 명령이 실패했을 때 어떤 명령이 왜 실패했는지 담아 던집니다."""

    def __init__(self, result: CommandResult) -> None:
        reason = (
            result.error or result.stderr.strip() or f"종료 코드 {result.exit_code}"
        )
        super().__init__(f"{' '.join(result.args)} 실패: {reason}")
        self.result = result


@dataclass
class Worktree:
    repo: Path
    path: Path
    branch: str


def git(repo: Path, *args: str) -> str:
    env = None
    if args[:2] == ("worktree", "add"):
        # 오류 문구로 브랜치 이름 충돌을 구분하므로 메시지 언어를 고정합니다.
        env = {**os.environ, "LC_ALL": "C"}
    result = run_command(["git", *args], repo, env=env)
    if not result.ok:
        raise GitError(result)
    return result.stdout


def snapshot(repo: Path) -> tuple[str, str]:
    """원본 폴더가 바뀌었는지 비교하려고 HEAD와 변경 목록을 함께 기록합니다."""
    head = git(repo, "rev-parse", "HEAD").strip()
    status = git(repo, "status", "--porcelain")
    return head, status


def _branches(repo: Path) -> set[str]:
    refs = git(repo, "for-each-ref", "--format=%(refname:strip=2)", "refs/heads/")
    return {ref.casefold() for ref in refs.splitlines()}


def _candidate(branch: str, refs: set[str]) -> str:
    root = branch.partition("/")[0]
    if root in refs or any(ref.startswith(branch + "/") for ref in refs):
        branch = branch.replace("/", "_")
    for number in range(1, 1001):
        name = branch if number == 1 else f"{branch}_{number}"
        if name not in refs and not any(ref.startswith(name + "/") for ref in refs):
            return name
    raise RuntimeError("사용 가능한 작업 브랜치 이름을 찾지 못했습니다.")


def create_worktree(
    repo: Path,
    base: str = "HEAD",
    name: str | None = None,
    prefix: str = BRANCH_PREFIX,
    *,
    branch: str | None = None,
) -> Worktree:
    name = name or datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    # 저장소 안이 아니라 시스템 임시 폴더에 만들어 원본 폴더에 파일이 생기지 않게 합니다.
    path = Path(tempfile.mkdtemp(prefix="banjang-wt-")) / name
    try:
        target = _candidate(branch, _branches(repo)) if branch else f"{prefix}{name}"
        remaining = 10
        while remaining:
            remaining -= 1
            wt = Worktree(repo, path, target)
            try:
                git(repo, "worktree", "add", "-b", target, str(path), base)
            except GitError as exc:
                if path.exists():
                    remove_worktree(wt)
                    raise
                # 체크아웃 실패로 새 브랜치만 남을 수도 있어 생성 충돌만 재시도합니다.
                reason = exc.result.stderr
                collision = (
                    "already exists" in reason
                    or f"cannot lock ref 'refs/heads/{target}'" in reason
                )
                if not branch or not collision or exc.result.error or not remaining:
                    raise
                next_target = _candidate(branch, _branches(repo))
                if next_target == target:
                    raise
                target = next_target
                continue
            return wt
    finally:
        if path.parent.exists() and not any(path.parent.iterdir()):
            path.parent.rmdir()


def matches_worktree(wt: Worktree) -> bool:
    if not (wt.path / ".git").is_file() or wt.path.is_symlink():
        return False
    entries = git(wt.repo, "worktree", "list", "--porcelain", "-z").split("\0\0")
    return any(
        entry.startswith(f"worktree {wt.path.resolve()}\0")
        and f"branch refs/heads/{wt.branch}" in entry.split("\0")
        for entry in entries
    )


def remove_worktree(wt: Worktree) -> None:
    # 폴더가 사라진 뒤 같은 이름으로 만든 사용자 브랜치는 삭제하지 않습니다.
    if not matches_worktree(wt):
        return
    # 작업 중 남은 미커밋 변경도 제거하기 위해 --force를 사용합니다.
    git(wt.repo, "worktree", "remove", "--force", str(wt.path))
    git(wt.repo, "branch", "-D", "--", wt.branch)
    parent = wt.path.parent
    if parent.exists() and not any(parent.iterdir()):
        parent.rmdir()
