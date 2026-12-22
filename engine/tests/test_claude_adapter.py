import pytest

from banjang.adapters.base import AgentStatus
from banjang.adapters.claude import agent_env, parse_agent_output
from banjang.runner import CommandResult


def _raw(stdout: str, exit_code: int | None = 0, error: str | None = None):
    return CommandResult(["claude"], exit_code, stdout, "", error)


def test_parse_success() -> None:
    out = '{"is_error": false, "result": "done", "total_cost_usd": 0.1, "num_turns": 2}'
    result = parse_agent_output(_raw(out))
    assert result.status is AgentStatus.SUCCESS and result.turns == 2


def test_parse_usage_limit() -> None:
    out = '{"is_error": true, "result": "Claude usage limit reached"}'
    assert parse_agent_output(_raw(out, 1)).status is AgentStatus.USAGE_LIMITED


def test_parse_not_json() -> None:
    assert parse_agent_output(_raw("oops", 1)).status is AgentStatus.FAILED


def test_parse_not_run() -> None:
    result = parse_agent_output(_raw("", None, "시간 초과: 1초"))
    assert result.status is AgentStatus.NOT_RUN


def test_agent_env_drops_session_variables(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CLAUDECODE", "1")
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "x")
    env = agent_env()
    assert "CLAUDECODE" not in env and "CLAUDE_CODE_SESSION_ID" not in env
    assert "PATH" in env
