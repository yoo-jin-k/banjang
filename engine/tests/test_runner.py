import sys
from pathlib import Path

from banjang.runner import run_command

PY = sys.executable


def test_run_command_success(tmp_path: Path) -> None:
    result = run_command([PY, "-c", "print('hi')"], tmp_path)
    assert result.ok and result.exit_code == 0 and result.stdout.strip() == "hi"


def test_run_command_nonzero_exit(tmp_path: Path) -> None:
    result = run_command([PY, "-c", "import sys; sys.exit(3)"], tmp_path)
    assert not result.ok and result.exit_code == 3 and result.error is None


def test_run_command_missing_cwd(tmp_path: Path) -> None:
    result = run_command([PY, "-c", "pass"], tmp_path / "missing")
    assert (
        not result.ok
        and result.exit_code is None
        and "실행 불가" in (result.error or "")
    )


def test_run_command_timeout(tmp_path: Path) -> None:
    result = run_command(
        [PY, "-c", "import time; time.sleep(3)"], tmp_path, timeout=0.5
    )
    assert not result.ok and "시간 초과" in (result.error or "")
