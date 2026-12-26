from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from .state import InvalidTransition, RunState, transition


@dataclass(frozen=True)
class RunSnapshot:
    state: RunState = RunState.CREATED
    attempt: int = 0
    last_feedback: str = ""
    feedback_source: RunState | None = None
    max_retries: int | None = None
    revisions: tuple[str, ...] = ()
    revision_offset: int = 0

    @property
    def revising(self) -> bool:
        return bool(self.revisions) and self.state in {
            RunState.IMPLEMENTING,
            RunState.TESTING,
            RunState.REVIEWING,
        }

    def prompt(self, task: str) -> str:
        if not self.revisions:
            return task
        lines = [task, "", "사용자 의견 (뒤에 온 의견을 우선합니다)"]
        for i, text in enumerate(self.revisions, 1):
            label = " (이번 요청)" if i == len(self.revisions) else ""
            lines.append(f"{i}{label}: {text}")
        lines.append(
            "원래 작업과 의견이 다르면 의견을 기준으로 구현과 검토를 진행하세요. "
            "이전 변경은 이미 작업 폴더에 있으니 유지하고 의견에 해당하는 부분만 고치세요."
        )
        return "\n".join(lines)


def replay(events: Iterable[dict[str, Any]]) -> RunSnapshot:
    state = RunState.CREATED
    attempt = 0
    feedback = ""
    source = None
    limit = None
    revisions = []
    offset = 0
    for event in events:
        if event["type"] != "state_changed":
            continue
        data = event["payload"]
        try:
            previous = RunState(data["from"])
            target = RunState(data["to"])
        except (KeyError, ValueError) as exc:
            raise InvalidTransition("전이 기록의 상태가 올바르지 않습니다.") from exc
        if previous != state:
            raise InvalidTransition(f"기록이 {state.value}에서 이어지지 않습니다.")
        if (
            previous in {RunState.IMPLEMENTING, RunState.TESTING}
            and target == RunState.AWAITING_APPROVAL
            and not (revisions and data.get("revision_failed") is True)
        ):
            raise InvalidTransition("의견 반영 실패 기록이 필요합니다.")
        state = transition(previous, target)
        if previous == RunState.CREATED:
            limit = data.get("max_retries")
        elif state == RunState.IMPLEMENTING:
            feedback = data["reason"]
            source = previous
            if previous == RunState.AWAITING_APPROVAL:
                revisions.append(feedback)
                offset = attempt
        if state == RunState.IMPLEMENTING:
            attempt += 1
    return RunSnapshot(
        state, attempt, feedback, source, limit, tuple(revisions), offset
    )
