from enum import Enum


class RunState(Enum):
    CREATED = "created"
    IMPLEMENTING = "implementing"
    TESTING = "testing"
    REVIEWING = "reviewing"
    AWAITING_APPROVAL = "awaiting_approval"
    MERGING = "merging"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    USAGE_LIMITED = "usage_limited"
    REJECTED = "rejected"


TRANSITIONS: dict[RunState, frozenset[RunState]] = {
    RunState.CREATED: frozenset(
        {RunState.IMPLEMENTING, RunState.FAILED, RunState.REJECTED}
    ),
    RunState.IMPLEMENTING: frozenset(
        {
            RunState.TESTING,
            RunState.USAGE_LIMITED,
            RunState.FAILED,
            RunState.REJECTED,
            RunState.AWAITING_APPROVAL,
        }
    ),
    RunState.TESTING: frozenset(
        {
            RunState.REVIEWING,
            RunState.IMPLEMENTING,
            RunState.FAILED,
            RunState.REJECTED,
            RunState.AWAITING_APPROVAL,
        }
    ),
    RunState.REVIEWING: frozenset(
        {
            RunState.AWAITING_APPROVAL,
            RunState.IMPLEMENTING,
            RunState.FAILED,
            RunState.REJECTED,
        }
    ),
    RunState.AWAITING_APPROVAL: frozenset(
        {RunState.IMPLEMENTING, RunState.MERGING, RunState.REJECTED, RunState.FAILED}
    ),
    RunState.MERGING: frozenset(
        {RunState.SUCCEEDED, RunState.AWAITING_APPROVAL, RunState.FAILED}
    ),
    RunState.SUCCEEDED: frozenset(),
    RunState.FAILED: frozenset(),
    RunState.USAGE_LIMITED: frozenset(),
    RunState.REJECTED: frozenset(),
}


class InvalidTransition(ValueError):
    pass


def transition(current: RunState, target: RunState) -> RunState:
    if target not in TRANSITIONS[current]:
        raise InvalidTransition(
            f"허용되지 않은 전이입니다: {current.value} → {target.value}"
        )
    return target


def is_terminal(state: RunState) -> bool:
    return not TRANSITIONS[state]
