import runpy
from datetime import UTC, datetime
from unittest.mock import Mock

import pytest
import usage_check

from banjang import usage


@pytest.mark.parametrize(
    "claude_ok, codex_ok", [(True, False), (False, True), (True, True), (False, False)]
)
def test_usage_output(monkeypatch, capsys, claude_ok, codex_ok):
    window = usage.UsageWindow(
        label="5시간", used_percent=12.5, resets_at=datetime(2026, 1, 1, tzinfo=UTC)
    )
    for agent, ok in (("claude", claude_ok), ("codex", codex_ok)):
        result = usage._result(agent, [window] if ok else [])
        monkeypatch.setattr(usage, f"{agent}_usage", Mock(return_value=result))

    assert usage_check.print_usage() is (claude_ok or codex_ok)
    captured = capsys.readouterr()
    assert captured.err == ""
    assert f"claude ok={claude_ok}" in captured.out
    assert f"codex ok={codex_ok}" in captured.out
    expected = "label=5시간 used_percent=12.5% resets_at=2026-01-01T00:00:00+00:00"
    assert captured.out.count(expected) == claude_ok + codex_ok
    assert captured.out.count("detail=확인 불가") == 2 - claude_ok - codex_ok


@pytest.mark.parametrize(
    "claude_ok, codex_ok, expected_code",
    [(True, False, 0), (False, True, 0), (True, True, 0), (False, False, 1)],
)
def test_usage_exit_code(monkeypatch, claude_ok, codex_ok, expected_code):
    for agent, ok in (("claude", claude_ok), ("codex", codex_ok)):
        result = Mock(agent=agent, ok=ok, detail=None, windows=[])
        monkeypatch.setattr(usage, f"{agent}_usage", Mock(return_value=result))

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(usage_check.__file__, run_name="__main__")

    assert exit_info.value.code == expected_code
