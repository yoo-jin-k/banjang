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
    result = run_command(["git", *args], repo)
    if not result.ok:
        raise GitError(result)
    return result.stdout


def snapshot(repo: Path) -> tuple[str, str]:
    """원본 폴더가 바뀌었는지 비교하려고 HEAD와 변경 목록을 함께 기록합니다."""
    head = git(repo, "rev-parse", "HEAD").strip()
    status = git(repo, "status", "--porcelain")
    return head, status


def create_worktree(
    repo: Path, base: str = "HEAD", name: str | None = None, prefix: str = BRANCH_PREFIX
) -> Worktree:
    # 이름에 시각을 넣어 같은 저장소에서 여러 작업이 동시에 돌아도 겹치지 않게 합니다.
    name = name or datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    branch = f"{prefix}{name}"
    # 저장소 안이 아니라 시스템 임시 폴더에 만들어 원본 폴더에 파일이 생기지 않게 합니다.
    path = Path(tempfile.mkdtemp(prefix="banjang-wt-")) / name
    try:
        git(repo, "worktree", "add", "-b", branch, str(path), base)
    except GitError:
        if not any(path.parent.iterdir()):
            path.parent.rmdir()
        raise
    return Worktree(repo, path, branch)


def remove_worktree(wt: Worktree) -> None:
    # 작업 중 남은 미커밋 변경도 제거하기 위해 --force를 사용합니다.
    # 브랜치는 Worktree를 지운 뒤에만 삭제할 수 있습니다.
    # 다른 실행의 작업 트리까지 정리하지 않도록 등록된 대상만 제거합니다.
    paths = git(wt.repo, "worktree", "list", "--porcelain", "-z").split("\0")
    if f"worktree {wt.path.resolve()}" in paths:
        git(wt.repo, "worktree", "remove", "--force", str(wt.path))
    if git(wt.repo, "branch", "--list", wt.branch).strip():
        git(wt.repo, "branch", "-D", wt.branch)
    # mkdtemp로 만든 상위 폴더도 비었으면 지웁니다.
    parent = wt.path.parent
    if parent.exists() and not any(parent.iterdir()):
        parent.rmdir()
