import pytest

from banjang.adapters import claude
from banjang.adapters.base import AgentStatus
from banjang.adapters.claude import agent_env, parse_agent_output
from banjang.runner import CommandResult


def _raw(stdout: str, exit_code: int | None = 0, error: str | None = None):
    return CommandResult(["claude"], exit_code, stdout, "", error)


def test_allowed_commands():
    args = claude.build_claude_args("task", allowed_commands=["uvx pytest -q", "make"])
    assert args[args.index("--permission-mode") + 1] == "dontAsk"
    allowed = args[args.index("--allowedTools") + 1]
    assert allowed == "Read Edit Write Glob Grep Bash(uvx pytest -q:*) Bash(make:*)"
    denied = args[args.index("--disallowedTools") + 1]
    assert denied == (
        "Bash(git commit:*) Bash(git push:*) Bash(git merge:*) "
        "Bash(git reset:*) Bash(git checkout:*) Bash(rm:*)"
    )


def test_read_only_ignores_commands():
    args = claude.build_claude_args("task", read_only=True, allowed_commands=["pytest"])
    assert args == claude.build_claude_args("task", read_only=True)
    assert args[args.index("--disallowedTools") + 1] == "Bash Edit Write NotebookEdit"
    assert args[args.index("--tools") + 1] == "Read,Glob,Grep"


@pytest.mark.parametrize("commands", [None, []])
def test_no_commands_blocks_bash(commands):
    args = claude.build_claude_args("task", allowed_commands=commands)
    assert args[args.index("--disallowedTools") + 1] == "Bash"
    assert args[args.index("--allowedTools") + 1] == "Read Edit Write Glob Grep"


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


def test_missing_agent(tmp_path, monkeypatch):
    monkeypatch.setattr(claude, "find_tool", lambda name, env: None)
    monkeypatch.setattr(claude, "run_command", lambda *a, **kw: pytest.fail("실행"))
    result = claude.run_agent("test", tmp_path)
    assert result.status is AgentStatus.NOT_RUN
    assert result.summary == "에이전트 실행 파일을 찾을 수 없습니다."
