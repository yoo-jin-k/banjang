from banjang.adapters.base import AgentResult, AgentStatus
from banjang.retry import Outcome, run_with_retries
from banjang.runner import CommandResult


def _agent(status: AgentStatus = AgentStatus.SUCCESS):
    prompts: list[str] = []

    def call(prompt: str) -> AgentResult:
        prompts.append(prompt)
        return AgentResult(status, "ok")

    return call, prompts


def _tests(*outcomes: int | None):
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
