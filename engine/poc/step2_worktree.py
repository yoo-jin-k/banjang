"""PoC 2단계: Worktree와 브랜치를 만들고 정리하기

목표: 연습용 저장소의 원본 작업 폴더를 건드리지 않고, 작업 전용 Worktree와
      브랜치를 만들었다가 깨끗하게 지운다.

확인할 것
- 만들기 전후로 원본 폴더의 HEAD와 변경 목록이 같은지
- 정리 후 worktree 목록과 브랜치 목록에 흔적이 남지 않는지

실행: (engine 폴더에서) uv run python poc/step2_worktree.py
"""

import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from step1_run import PLAYGROUND, CommandResult, run_command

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
    repo: Path, base: str = "HEAD", name: str | None = None
) -> Worktree:
    # 이름에 시각을 넣어 같은 저장소에서 여러 작업이 동시에 돌아도 겹치지 않게 합니다.
    name = name or datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    branch = f"{BRANCH_PREFIX}{name}"
    # 저장소 안이 아니라 시스템 임시 폴더에 만들어 원본 폴더에 파일이 생기지 않게 합니다.
    path = Path(tempfile.mkdtemp(prefix="banjang-wt-")) / name
    git(repo, "worktree", "add", "-b", branch, str(path), base)
    return Worktree(repo, path, branch)


def remove_worktree(wt: Worktree) -> None:
    # --force: AI가 남긴 미커밋 변경이 있어도 실험용 Worktree는 지웁니다.
    # 브랜치는 Worktree를 지운 뒤에만 삭제할 수 있습니다.
    if wt.path.exists():
        git(wt.repo, "worktree", "remove", "--force", str(wt.path))
    git(wt.repo, "worktree", "prune")
    if git(wt.repo, "branch", "--list", wt.branch).strip():
        git(wt.repo, "branch", "-D", wt.branch)
    # mkdtemp로 만든 상위 폴더도 비었으면 지웁니다.
    parent = wt.path.parent
    if parent.exists() and not any(parent.iterdir()):
        parent.rmdir()


def main() -> None:
    print(f"대상 저장소: {PLAYGROUND}")
    before = snapshot(PLAYGROUND)

    wt = create_worktree(PLAYGROUND)
    print(f"\n만든 Worktree: {wt.path}")
    print(f"만든 브랜치: {wt.branch}")
    print(git(PLAYGROUND, "worktree", "list").rstrip())

    # Worktree 안에서 파일을 바꿔도 원본 폴더에는 영향이 없어야 합니다.
    (wt.path / "scratch.txt").write_text(
        "worktree 안에서만 생긴 파일\n", encoding="utf-8"
    )
    print(f"\nWorktree 변경 목록:\n{git(wt.path, 'status', '--porcelain').rstrip()}")
    print(f"원본 변경 목록: {snapshot(PLAYGROUND)[1].strip() or '(없음)'}")

    remove_worktree(wt)
    after = snapshot(PLAYGROUND)
    print("\n정리 후 worktree 목록:")
    print(git(PLAYGROUND, "worktree", "list").rstrip())
    left = git(PLAYGROUND, "branch", "--list", f"{BRANCH_PREFIX}*").strip()
    print(f"남은 실험 브랜치: {left or '(없음)'}")
    print(f"원본 HEAD와 변경 목록 동일: {before == after}")


if __name__ == "__main__":
    main()
