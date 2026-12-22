from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any

from .adapters.base import AgentResult, AgentStatus
from .billing import BillingMode
from .runner import CommandResult, run_command

MAX_RETRIES = 2
TEST_TIMEOUT_SECONDS = 120
LOG_TAIL_CHARS = 3000


class Outcome(Enum):
    PASSED = "passed"
    RETRIES_EXHAUSTED = "retries_exhausted"
    USAGE_LIMITED = "usage_limited"
    AGENT_NOT_RUN = "agent_not_run"
    TESTS_NOT_RUN = "tests_not_run"


@dataclass
class RetryReport:
    outcome: Outcome
    attempts: int
    agent_results: list[AgentResult] = field(default_factory=list)
    last_test: CommandResult | None = None


EventSink = Callable[[str, dict[str, Any]], None]


def _ignore(_type: str, _payload: dict[str, Any]) -> None:
    return None


def tail(text: str, limit: int = LOG_TAIL_CHARS) -> str:
    # 실패 로그 전체를 붙이면 프롬프트가 길어져 비용이 늘어 끝부분만 씁니다.
    # pytest는 요약과 실패 원인을 끝부분에 출력합니다.
    return text if len(text) <= limit else "...(앞부분 생략)\n" + text[-limit:]


def feedback_prompt(task: str, test: CommandResult) -> str:
    log = tail(f"{test.stdout}\n{test.stderr}".strip())
    return (
        f"{task}\n\n"
        "이전 시도 후 테스트가 실패했습니다. 아래 로그를 보고 실패 원인을 고치세요. "
        "테스트 파일은 요구사항이므로 수정하지 마세요.\n\n"
        f"```\n{log}\n```"
    )


def run_with_retries(
    task: str,
    agent: Callable[[str], AgentResult],
    run_tests: Callable[[], CommandResult],
    max_retries: int = MAX_RETRIES,
    emit: EventSink = _ignore,
    *,
    billing: BillingMode = BillingMode.SUBSCRIPTION,
) -> RetryReport:
    cost = {"cost_kind": "estimated"} if billing is BillingMode.SUBSCRIPTION else {}
    report = RetryReport(Outcome.RETRIES_EXHAUSTED, attempts=0)
    prompt = task
    for attempt in range(1, max_retries + 2):
        report.attempts = attempt
        emit("agent_started", {"attempt": attempt, "prompt_chars": len(prompt)})
        result = agent(prompt)
        report.agent_results.append(result)
        emit(
            "agent_finished",
            {
                "attempt": attempt,
                "status": result.status.value,
                "cost_usd": result.cost_usd,
                **cost,
                "turns": result.turns,
                "summary": result.summary[:500],
            },
        )

        if result.status is AgentStatus.USAGE_LIMITED:
            report.outcome = Outcome.USAGE_LIMITED
            return report
        if result.status is AgentStatus.NOT_RUN:
            report.outcome = Outcome.AGENT_NOT_RUN
            return report

        # 에이전트가 오류로 끝나도 파일은 일부 바뀌었을 수 있어 테스트로 판정합니다.
        test = run_tests()
        report.last_test = test
        emit(
            "tests_finished",
            {
                "attempt": attempt,
                "ok": test.ok,
                "exit_code": test.exit_code,
                "error": test.error,
            },
        )
        if test.error:
            report.outcome = Outcome.TESTS_NOT_RUN
            return report
        if test.ok:
            report.outcome = Outcome.PASSED
            return report
        prompt = feedback_prompt(task, test)

    report.outcome = Outcome.RETRIES_EXHAUSTED
    return report


def pytest_runner(cwd: Path) -> Callable[[], CommandResult]:
    def run() -> CommandResult:
        return run_command(["uvx", "pytest", "-q"], cwd, timeout=TEST_TIMEOUT_SECONDS)

    return run
