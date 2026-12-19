"""PoC 4단계: 테스트가 실패하면 로그를 붙여 다시 요청하기 (최대 2회)

흐름: 에이전트 실행 → 엔진이 테스트 실행 → 실패하면 실패 로그를 붙여 재요청
      → 재시도 상한(2회)에 닿거나 재시도해도 소용없는 실패면 멈춤

설계 메모
- 재시도 판단(run_with_retries)은 입출력을 모르는 순수 로직입니다.
  에이전트와 테스트 실행을 함수로 받아서, 가짜 함수로 모든 분기를 테스트할 수 있습니다.
- 사용량 제한, 실행 불가, 테스트 실행 자체 실패는 재시도하지 않습니다.
  같은 환경에서 다시 해도 결과가 같아 사용량만 낭비하기 때문입니다.

실행: (engine 폴더에서) uv run python poc/step4_retry.py
주의: 에이전트를 최대 3번(첫 시도 + 재시도 2번) 호출합니다.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any

from step1_run import PLAYGROUND, CommandResult, run_command
from step2_worktree import create_worktree, git, remove_worktree, snapshot
from step3_agent import AgentResult, AgentStatus, run_agent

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


# 엔진이 각 단계를 바깥(5단계의 기록기 등)에 알릴 때 쓰는 함수 형태입니다.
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
) -> RetryReport:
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


# 일부러 요구사항 일부만 알려 주는 첫 지시입니다. 숨은 요구사항(multiply)은
# 테스트에만 있어서, 첫 시도는 실패하고 로그를 받은 재시도에서 고쳐지는지 봅니다.
SPEC_TEST = """import pytest

from calc import divide, multiply


def test_divide_by_zero():
    with pytest.raises(ValueError):
        divide(1, 0)


def test_multiply():
    assert multiply(3, 4) == 12
"""
TASK = (
    "calc.py의 divide 함수가 b가 0이면 ValueError를 발생시키도록 고치세요. "
    "test_*.py 파일은 수정하지 마세요."
)


def print_event(event_type: str, payload: dict[str, Any]) -> None:
    print(f"[{event_type}] {payload}")


def main() -> None:
    before = snapshot(PLAYGROUND)
    wt = create_worktree(PLAYGROUND)
    print(f"Worktree: {wt.path}")
    try:
        (wt.path / "test_spec.py").write_text(SPEC_TEST, encoding="utf-8")
        report = run_with_retries(
            TASK,
            agent=lambda prompt: run_agent(prompt, wt.path),
            run_tests=pytest_runner(wt.path),
            emit=print_event,
        )
        print(f"\n결과: {report.outcome.value}, 시도 횟수: {report.attempts}")
        costs = [r.cost_usd or 0 for r in report.agent_results]
        print(f"보고된 비용 합계(USD): {sum(costs):.4f}")
        if report.last_test:
            print(f"\n마지막 테스트 출력:\n{tail(report.last_test.stdout, 800)}")
        print(f"\n최종 변경 내용:\n{git(wt.path, 'diff').rstrip() or '(없음)'}")
    finally:
        remove_worktree(wt)
    print(f"\n원본 HEAD와 변경 목록 동일: {before == snapshot(PLAYGROUND)}")


if __name__ == "__main__":
    main()
