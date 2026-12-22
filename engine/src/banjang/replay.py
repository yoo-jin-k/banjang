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


def replay(events: Iterable[dict[str, Any]]) -> RunSnapshot:
    state = RunState.CREATED
    attempt = 0
    feedback = ""
    source = None
    limit = None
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
        state = transition(previous, target)
        if previous == RunState.CREATED:
            limit = data.get("max_retries")
        elif state == RunState.IMPLEMENTING:
            feedback = data["reason"]
            source = previous
        if state == RunState.IMPLEMENTING:
            attempt += 1
    return RunSnapshot(state, attempt, feedback, source, limit)
