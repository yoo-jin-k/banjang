"""PoC 단계별 동작을 실제 AI 호출 없이 검사합니다."""

import subprocess
import sys
from pathlib import Path

import pytest
from step1_run import run_command
from step2_worktree import (
    BRANCH_PREFIX,
    create_worktree,
    git,
    remove_worktree,
    snapshot,
)
from step3_agent import AgentResult, AgentStatus, agent_env, parse_agent_output
from step4_retry import Outcome, run_with_retries
from step5_record import EventStore

PY = sys.executable


# 1단계: 외부 명령 결과 분류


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


# 2단계: Worktree 생성과 정리


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    path = tmp_path / "repo"
    path.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=path, check=True)
    (path / "a.txt").write_text("a\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=path, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "commit",
            "-qm",
            "init",
        ],
        cwd=path,
        check=True,
    )
    return path


def test_worktree_is_isolated_and_cleaned(repo: Path) -> None:
    before = snapshot(repo)
    wt = create_worktree(repo, name="case1")
    (wt.path / "b.txt").write_text("b\n", encoding="utf-8")
    assert snapshot(repo) == before

    remove_worktree(wt)
    assert snapshot(repo) == before
    assert not wt.path.exists()
    assert git(repo, "branch", "--list", f"{BRANCH_PREFIX}*").strip() == ""


# 3단계: 에이전트 출력 해석


def _raw(stdout: str, exit_code: int | None = 0, error: str | None = None):
    from step1_run import CommandResult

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


# 4단계: 재시도 판단


def _agent(status: AgentStatus = AgentStatus.SUCCESS):
    prompts: list[str] = []

    def call(prompt: str) -> AgentResult:
        prompts.append(prompt)
        return AgentResult(status, "ok")

    return call, prompts


def _tests(*outcomes: int | None):
    from step1_run import CommandResult

    queue = list(outcomes)

    def run() -> CommandResult:
        code = queue.pop(0)
        if code is None:
            return CommandResult(["pytest"], None, "", "", "시간 초과: 1초")
        return CommandResult(
            ["pytest"], code, f"FAILED log {code}" if code else "passed", ""
        )

    return run


def test_retry_passes_after_feedback() -> None:
    agent, prompts = _agent()
    report = run_with_retries("task", agent, _tests(1, 0))
    assert report.outcome is Outcome.PASSED and report.attempts == 2
    assert "FAILED log 1" in prompts[1]


def test_retry_stops_at_limit() -> None:
    agent, prompts = _agent()
    report = run_with_retries("task", agent, _tests(1, 1, 1), max_retries=2)
    assert report.outcome is Outcome.RETRIES_EXHAUSTED
    assert report.attempts == 3 and len(prompts) == 3


def test_usage_limit_is_not_retried() -> None:
    agent, prompts = _agent(AgentStatus.USAGE_LIMITED)
    report = run_with_retries("task", agent, _tests())
    assert report.outcome is Outcome.USAGE_LIMITED and len(prompts) == 1


def test_tests_not_run_is_not_retried() -> None:
    agent, prompts = _agent()
    report = run_with_retries("task", agent, _tests(None))
    assert report.outcome is Outcome.TESTS_NOT_RUN and len(prompts) == 1


def test_retry_emits_events_in_order() -> None:
    agent, _ = _agent()
    seen: list[str] = []
    run_with_retries("task", agent, _tests(1, 0), emit=lambda t, _p: seen.append(t))
    assert seen == [
        "agent_started",
        "agent_finished",
        "tests_finished",
        "agent_started",
        "agent_finished",
        "tests_finished",
    ]


# 5단계: 이벤트 기록


def test_event_store_persists_in_order(tmp_path: Path) -> None:
    db = tmp_path / "events.db"
    store = EventStore(db)
    run_id = store.start_run("task", tmp_path)
    store.append(run_id, "step", {"n": 1})
    store.finish_run(run_id, "passed")
    store.close()

    reader = EventStore(db)
    events = reader.events(run_id)
    assert [e["seq"] for e in events] == [1, 2, 3]
    assert [e["type"] for e in events] == ["run_started", "step", "run_finished"]
    assert reader.run(run_id)["status"] == "passed"
    reader.close()
