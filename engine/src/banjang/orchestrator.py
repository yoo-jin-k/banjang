"""완료와 전이가 함께 저장된 단계는 건너뛰고, 시작만 남은 단계는 다시 실행합니다.

최소 한 번 실행하므로 병합처럼 외부 효과가 있는 단계는 중복 호출에 대비해야 합니다.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from .adapters.base import AgentResult, AgentStatus
from .replay import RunSnapshot, replay
from .retry import MAX_RETRIES, feedback_prompt, tail
from .runner import CommandResult
from .state import RunState, is_terminal, transition
from .store import EventStore

RUN_TIMEOUT = "실행 시간 초과"
SUMMARY_LIMIT = 4000
OMISSION = "…(뒷부분 생략)"


def _short_summary(text: str) -> str:
    if len(text) <= SUMMARY_LIMIT:
        return text
    return text[: SUMMARY_LIMIT - len(OMISSION)] + OMISSION


@dataclass(frozen=True)
class ReviewResult:
    approved: bool
    feedback: str
    retryable: bool = True
    skipped: bool = False

    @property
    def outcome(self) -> str:
        if self.skipped:
            return "skipped"
        if self.approved:
            return "passed"
        return "changes_requested" if self.retryable else "unfinished"


@dataclass
class Steps:
    implement: Callable[[str], AgentResult]
    run_tests: Callable[[], CommandResult]
    review: Callable[[], ReviewResult]
    merge: Callable[[], CommandResult]
    cost: dict = field(default_factory=dict, init=False)
    failure: Callable[[], str | None] = lambda: None
    merge_success: str = "병합 성공"
    test_success: str = "테스트 통과"
    review_task: Callable[[str], ReviewResult] | None = None
    check_running: Callable[[], None] = lambda: None


class Orchestrator:
    def __init__(self, store: EventStore, steps: Steps, max_retries: int = MAX_RETRIES):
        if max_retries < 0:
            raise ValueError("재시도 횟수는 0 이상이어야 합니다.")
        self.store = store
        self.steps = steps
        self.max_retries = max_retries

    def start(self, task: str, repo: Path) -> str:
        run_id = self.store.start_run(task, repo)
        self.advance(run_id)
        return run_id

    def resume(self, run_id: str) -> RunSnapshot:
        return self.advance(run_id)

    def approve(self, run_id: str) -> RunSnapshot:
        return self._decide(run_id, RunState.MERGING, "승인")

    def reject(self, run_id: str, reason: str) -> RunSnapshot:
        return self._decide(run_id, RunState.REJECTED, reason)

    def _decide(self, run_id: str, target: RunState, reason: str) -> RunSnapshot:
        events = self.store.events(run_id)
        state = replay(events).state
        transition(state, target)
        if error := self.steps.failure():
            target, reason = RunState.FAILED, error
        self.steps.check_running()
        self.store.append_events(
            run_id,
            [
                (
                    "state_changed",
                    {"from": state.value, "to": target.value, "reason": reason},
                )
            ],
            len(events),
        )
        return self.advance(run_id)

    def advance(self, run_id: str) -> RunSnapshot:
        run = self.store.run(run_id)
        if run is None:
            raise KeyError(run_id)
        while True:
            events = self.store.events(run_id)
            snap = replay(events)
            state = snap.state
            if is_terminal(state):
                if run["finished_at"] is None:
                    self.store.finish_run(run_id, state.value)
                return snap
            self.steps.check_running()
            error = self.steps.failure()
            if not error and state is RunState.AWAITING_APPROVAL:
                return snap

            seq = len(events)
            batch = []
            review = None
            if error:
                target, reason = RunState.FAILED, error
            elif state is RunState.CREATED:
                target, reason = RunState.IMPLEMENTING, "작업 시작"
            else:
                self.steps.check_running()
                step = {"step": state.value, "attempt": snap.attempt}
                self.store.append_events(
                    run_id,
                    [("step_started", {**step, "summary": f"{snap.attempt}회차 시작"})],
                    seq,
                )
                seq += 1
                self.steps.check_running()
                self.steps.cost.clear()
                result = self._execute(run["task"], snap)
                if isinstance(result, ReviewResult):
                    review = result.outcome
                    target = RunState.AWAITING_APPROVAL
                    reason = result.feedback or (
                        "검토 통과" if result.approved else "수정 요청"
                    )
                    if review == "changes_requested" and self._can_retry(snap):
                        target = RunState.IMPLEMENTING
                else:
                    target, reason = result
                if snap.revising or not is_terminal(target):
                    error = self.steps.failure()
                # 테스트를 통과했다면 시간 초과는 다음 검토 단계에서 처리합니다.
                if error and not (
                    target is RunState.REVIEWING and error == RUN_TIMEOUT
                ):
                    target, reason = RunState.FAILED, error
                step.update(self.steps.cost)
                batch.append(
                    ("step_finished", {**step, "summary": _short_summary(reason)})
                )
            if state is RunState.REVIEWING and error:
                review = "unfinished"
                if error == RUN_TIMEOUT:
                    target = RunState.AWAITING_APPROVAL
            revision_failed = (
                snap.revising
                and target in {RunState.FAILED, RunState.USAGE_LIMITED}
                and error in {None, RUN_TIMEOUT}
            )
            if revision_failed:
                target = RunState.AWAITING_APPROVAL
            transition(state, target)
            change = {"from": state.value, "to": target.value, "reason": reason}
            if review:
                change["review"] = review
            if revision_failed:
                change["revision_failed"] = True
            if state is RunState.CREATED:
                change["max_retries"] = self.max_retries
            batch.append(("state_changed", change))
            # 원본에 이미 반영됐을 수 있는 병합 결과는 종료 중에도 남깁니다.
            if state is not RunState.MERGING:
                self.steps.check_running()
            self.store.append_events(run_id, batch, seq)

    def _can_retry(self, snap: RunSnapshot) -> bool:
        limit = self.max_retries if snap.max_retries is None else snap.max_retries
        attempt = snap.attempt - snap.revision_offset
        return attempt <= limit

    def _execute(
        self, task: str, snap: RunSnapshot
    ) -> tuple[RunState, str] | ReviewResult:
        if snap.state is RunState.IMPLEMENTING:
            task = snap.prompt(task)
            prompt = task
            if snap.feedback_source is RunState.TESTING:
                prompt = f"{task}\n\n{snap.last_feedback}"
            elif snap.feedback_source is RunState.REVIEWING:
                prompt = f"{task}\n\n검토 수정 요청:\n{snap.last_feedback}"
            result = self.steps.implement(prompt)
            if result.status is AgentStatus.USAGE_LIMITED:
                return RunState.USAGE_LIMITED, result.summary or "사용량 제한"
            if result.status is AgentStatus.NOT_RUN:
                return RunState.FAILED, result.summary or "구현 실행 불가"
            # 오류로 끝나도 일부 변경이 남을 수 있어 테스트로 판정합니다.
            summary = _short_summary(result.summary)
            return RunState.TESTING, summary or result.status.value
        if snap.state is RunState.TESTING:
            test = self.steps.run_tests()
            if test.error:
                return RunState.FAILED, test.error
            if test.ok:
                return RunState.REVIEWING, self.steps.test_success
            if self._can_retry(snap):
                # 복원 시 원래 작업을 중복해서 붙이지 않도록 피드백 부분만 저장합니다.
                return RunState.IMPLEMENTING, feedback_prompt("", test).strip()
            log = tail(f"{test.stdout}\n{test.stderr}".strip())
            return RunState.FAILED, log or f"테스트 종료 코드 {test.exit_code}"
        if snap.state is RunState.REVIEWING:
            if snap.revisions and self.steps.review_task:
                return self.steps.review_task(snap.prompt(task))
            return self.steps.review()
        if snap.state is RunState.MERGING:
            merge = self.steps.merge()
            if merge.ok:
                if not merge.args:
                    return RunState.SUCCEEDED, "이미 원본에 반영된 작업입니다."
                return RunState.SUCCEEDED, self.steps.merge_success
            reason = merge.error or tail(merge.stderr)
            if not reason:
                reason = f"병합 종료 코드 {merge.exit_code}"
            return RunState.AWAITING_APPROVAL, reason
        raise ValueError(snap.state)
