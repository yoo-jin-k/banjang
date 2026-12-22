import subprocess
from dataclasses import dataclass
from pathlib import Path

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
    # 셸이 입력 문자열을 명령으로 해석하지 않도록 인자 목록을 전달합니다.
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
    except OSError as exc:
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
