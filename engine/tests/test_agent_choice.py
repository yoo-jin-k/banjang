from pathlib import Path
from unittest.mock import Mock

import pytest

from banjang.adapters import claude, codex
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.git import Worktree
from banjang.runner import CommandResult
from banjang.wiring import build_steps
from banjang.workflow import Agent, Workflow, load_workflow


@pytest.mark.parametrize("model", ["-x", " ", "a b", "a" * 65, "", "a\n"])
def test_invalid_model(model):
    with pytest.raises(ValueError):
        Agent(model=model)


def test_examples():
    examples = list((Path(__file__).resolve().parents[2] / "workflows").glob("*.yaml"))
    assert examples
    for path in examples:
        load_workflow(path)
    assert Agent().model is None
    assert Agent().kind == "claude"
    assert "sonnet" in claude.build_claude_args("task", None)


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_adapter_selection(kind, monkeypatch, tmp_path):
    agents = {}
    for module, name in [(claude, "claude"), (codex, "codex")]:
        agents[name] = Mock(return_value=AgentResult(AgentStatus.SUCCESS, "ok"))
        monkeypatch.setattr(module, "run_agent", agents[name])
    workflow = Workflow(name="test", task="task", repo=tmp_path, agent=Agent(kind=kind))
    wt = Worktree(tmp_path, tmp_path / "work", "test")
    build_steps(workflow, wt).implement("task")
    agents[kind].assert_called_once_with(
        "task\n테스트 명령: uvx pytest -q을 실행해 확인할 수 있습니다",
        wt.path,
        timeout=300,
        model=None,
        read_only=False,
        billing=workflow.billing,
        **({"allowed_commands": ["uvx pytest -q"]} if kind == "claude" else {}),
    )
    assert sum(agent.call_count for agent in agents.values()) == 1


@pytest.mark.parametrize("read_only", [True, False])
@pytest.mark.parametrize("model", [None, "test.v1:2"])
def test_command(tmp_path, monkeypatch, read_only, model):
    env = {"PATH": "/bin"}
    monkeypatch.setattr(codex, "agent_env", lambda mode: env)
    find = Mock(return_value="/bin/codex")
    monkeypatch.setattr(codex, "find_tool", find)
    command = Mock(return_value=CommandResult([], 0, "", ""))
    monkeypatch.setattr(codex, "run_command", command)
    result = codex.run_agent("task", tmp_path, 8, model=model, read_only=read_only)
    find.assert_called_once_with("codex", env)
    mode = "read-only" if read_only else "workspace-write"
    expected = [
        "/bin/codex",
        "exec",
        "--ignore-user-config",
        "--ignore-rules",
        "--json",
        "--ephemeral",
        "-s",
        mode,
        "-C",
        str(tmp_path),
    ]
    if model:
        expected.extend(["-m", model])
    command.assert_called_once_with([*expected, "task"], tmp_path, timeout=8, env=env)
    assert result.status is AgentStatus.SUCCESS and result.summary == ""


@pytest.mark.parametrize("read_only", [True, False])
def test_codex_ignores_user_config_and_rules(tmp_path, read_only):
    args = codex.build_codex_args("-task", tmp_path, read_only=read_only)
    options = args[args.index("exec") + 1 : args.index("--")]
    assert "--ignore-user-config" in options
    assert "--ignore-rules" in options
    assert args[-1] == "-task"


def test_missing_tool(tmp_path, monkeypatch):
    monkeypatch.setattr(codex, "find_tool", lambda name, env: None)
    monkeypatch.setattr(codex, "run_command", Mock(side_effect=AssertionError))
    result = codex.run_agent("task", tmp_path)
    assert result.status is AgentStatus.NOT_RUN
    assert result.summary == "에이전트 실행 파일을 찾을 수 없습니다."


def test_last_message():
    raw = CommandResult(
        [],
        0,
        """
{"type":"item.completed","item":{"type":"agent_message","text":"first"}}
broken
[]
{"type":"item.completed","item":null}
{"type":"item.completed","item":{"type":"agent_message","text":"last"}}
{"type":"item.completed","item":{"type":"other","text":"ignored"}}
""",
        "",
    )
    result = codex.parse_codex_output(raw)
    assert result.status is AgentStatus.SUCCESS and result.summary == "last"
    assert result.raw is raw and result.cost_usd is None


@pytest.mark.parametrize(
    "code,stdout,stderr,error,status",
    [
        (0, '{"type":"turn.failed"}', "", None, AgentStatus.FAILED),
        (0, '{"type":"error"}', "", None, AgentStatus.FAILED),
        (1, "broken", "", None, AgentStatus.FAILED),
        (1, "", "RATE LIMIT", None, AgentStatus.USAGE_LIMITED),
        (0, '{"type":"error","message":"Quota"}', "", None, AgentStatus.USAGE_LIMITED),
        (None, "", "", "timeout", AgentStatus.NOT_RUN),
    ],
)
def test_failure(code, stdout, stderr, error, status):
    raw = CommandResult([], code, stdout, stderr + " private", error)
    result = codex.parse_codex_output(raw)
    assert result.status is status
    assert "private" not in result.summary and result.raw is None
