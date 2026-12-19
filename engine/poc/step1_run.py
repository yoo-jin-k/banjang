"""PoC 1단계: 명령 하나 실행하고 결과 받기

목표: banjang-playground 저장소에서 `git status`를 실행하고
      종료 코드와 출력 글자를 화면에 찍는다.

확인할 세 가지 결과
- 명령 성공: 종료 코드 0
- 명령 실패: 종료 코드가 0이 아님 (예: 없는 하위 명령)
- 실행 자체 실패: 예외 발생 (실행 파일 없음, 폴더 없음, 시간 초과)

실행: (engine 폴더에서) uv run python poc/step1_run.py
"""

import subprocess
from dataclasses import dataclass
from pathlib import Path

PLAYGROUND = Path(__file__).resolve().parents[3] / "banjang-playground"
TIMEOUT_SECONDS = 10


@dataclass
class CommandResult:
    """명령 한 번의 결과입니다. 엔진에서는 이 값이 이벤트 기록의 재료가 됩니다."""

    args: list[str]
    exit_code: int | None
    stdout: str
    stderr: str
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.error is None and self.exit_code == 0


def run_command(
    args: list[str],
    cwd: Path,
    timeout: float = TIMEOUT_SECONDS,
    env: dict[str, str] | None = None,
) -> CommandResult:
    # shell=True를 쓰지 않고 인자를 리스트로 넘깁니다. 셸 해석을 거치지 않아
    # AI가 만든 문자열이 섞여도 명령 주입이 일어나지 않습니다.
    # env를 주지 않으면 현재 프로세스의 환경변수를 그대로 물려줍니다.
    try:
        completed = subprocess.run(
            args,
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=env,
        )
    except FileNotFoundError as exc:
        # 실행 파일이나 cwd 폴더가 없으면 프로세스가 시작조차 되지 않습니다.
        return CommandResult(args, None, "", "", error=f"실행 불가: {exc}")
    except subprocess.TimeoutExpired as exc:
        # 시간 초과 시 subprocess.run이 자식 프로세스를 종료한 뒤 예외를 던집니다.
        return CommandResult(
            args,
            None,
            _to_text(exc.stdout),
            _to_text(exc.stderr),
            error=f"시간 초과: {timeout}초",
        )
    return CommandResult(args, completed.returncode, completed.stdout, completed.stderr)


def _to_text(value: str | bytes | None) -> str:
    # TimeoutExpired의 출력은 text=True여도 bytes로 올 수 있어 변환합니다.
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode(errors="replace")
    return value


def print_result(title: str, result: CommandResult) -> None:
    print(f"\n=== {title} ===")
    print(f"명령: {' '.join(result.args)}")
    print(f"성공 여부: {result.ok}")
    print(f"종료 코드: {result.exit_code}")
    if result.error:
        print(f"실행 오류: {result.error}")
    print(f"표준 출력:\n{result.stdout.rstrip() or '(없음)'}")
    print(f"표준 에러:\n{result.stderr.rstrip() or '(없음)'}")


def main() -> None:
    print(f"대상 저장소: {PLAYGROUND}")

    print_result("1. 정상 실행", run_command(["git", "status"], PLAYGROUND))
    print_result("2. 명령 실패 (종료 코드)", run_command(["git", "statuz"], PLAYGROUND))
    print_result(
        "3. 실행 불가 (폴더 없음)",
        run_command(["git", "status"], PLAYGROUND / "없는폴더"),
    )
    print_result("4. 시간 초과", run_command(["sleep", "3"], PLAYGROUND, timeout=1))


if __name__ == "__main__":
    main()
