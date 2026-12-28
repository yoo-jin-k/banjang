import os
import signal
import subprocess
import time
from collections.abc import Callable
from contextlib import suppress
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
    *,
    check_running: Callable[[], None] | None = None,
) -> CommandResult:
    # 셸이 입력 문자열을 명령으로 해석하지 않도록 인자 목록을 전달합니다.
    try:
        if check_running is not None:
            return _interruptible(args, cwd, timeout, env, check_running)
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


def _processes() -> dict[int, tuple[int, str]]:
    try:
        output = subprocess.check_output(
            ["/bin/ps", "-axo", "pid=,ppid=,lstart="],
            text=True,
            timeout=0.2,
            stderr=subprocess.DEVNULL,
        )
        rows = (line.split(None, 2) for line in output.splitlines())
        return {int(pid): (int(parent), start) for pid, parent, start in rows}
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def _terminate_tree(root: int) -> None:
    # 루트는 회수 전이라 번호가 재사용되지 않습니다. 그룹에는 다른 실행도 있습니다.
    def send(pid, sig):
        with suppress(OSError):
            os.kill(pid, sig)

    send(root, signal.SIGSTOP)
    children = {}
    snapshot = {}
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        rows = _processes()
        if not rows:
            time.sleep(0.01)
            continue
        snapshot = rows
        parents = {root}
        while True:
            found = {
                pid
                for pid, (parent, _) in rows.items()
                if parent in parents and pid > 1 and pid not in parents
            }
            if not found:
                break
            parents.update(found)
        new = False
        for pid in parents - {root}:
            if children.get(pid) != rows[pid][1]:
                children[pid] = rows[pid][1]
                send(pid, signal.SIGSTOP)
                new = True
        if not new:
            break

    def signal_tree(rows, *signals):
        # 부모가 먼저 끝나도 시작 시각이 같은 자식만 정리합니다.
        for sig in signals:
            for pid, start in children.items():
                if pid in rows and rows[pid][1] == start:
                    send(pid, sig)
            send(root, sig)

    signal_tree(snapshot, signal.SIGTERM, signal.SIGCONT)
    time.sleep(0.1)
    remaining = (_processes() or _processes()) if children else {}
    signal_tree(remaining, signal.SIGKILL)


def _interruptible(args, cwd, timeout, env, check_running):
    try:
        check_running()
    except InterruptedError:
        return CommandResult(args, None, "", "", "중단")
    with subprocess.Popen(
        args, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    ) as process:
        deadline = time.monotonic() + timeout
        error = f"시간 초과: {timeout}초"
        while (remaining := deadline - time.monotonic()) > 0:
            try:
                check_running()
            except InterruptedError:
                error = "중단"
                break
            try:
                stdout, stderr = process.communicate(timeout=min(0.1, remaining))
            except subprocess.TimeoutExpired:
                continue
            return CommandResult(
                args, process.returncode, _to_text(stdout), _to_text(stderr)
            )
        _terminate_tree(process.pid)
        try:
            stdout, stderr = process.communicate(timeout=0.2)
        except subprocess.TimeoutExpired as exc:
            # 트리에서 벗어난 프로세스가 파이프를 계속 열어 둘 수 있습니다.
            stdout, stderr = exc.stdout, exc.stderr
        return CommandResult(args, None, _to_text(stdout), _to_text(stderr), error)
